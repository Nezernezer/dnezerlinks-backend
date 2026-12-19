const express = require('express');
const router = express.Router();
const admin = require('firebase-admin');
const axios = require('axios');
const crypto = require('crypto');

const PAIRGATE_NETWORK_MAP = {
    MTN: 'mtn',
    AIRTEL: 'airtel',
    GLO: 'glo',
    '9MOBILE': '9mobile'
};

// WisePay: 1 = MTN, 2 = AIRTEL, 3 = GLO, 4 = 9MOBILE
const WISE_NETWORK_MAP = {
    MTN: '1',
    AIRTEL: '2',
    GLO: '3',
    '9MOBILE': '4'
};

// VTU Naija: 1 = MTN, 2 = GLO, 3 = 9MOBILE, 4 = AIRTEL
const VTUNAIJA_NETWORK_MAP = {
    MTN: '1',
    GLO: '2',
    '9MOBILE': '3',
    AIRTEL: '4'
};

// Clubkonnect (Nellobyte): 01 = MTN, 02 = Glo, 03 = 9mobile/Etisalat, 04 = Airtel
const CLUBKONNECT_NETWORK_MAP = {
    MTN: '01',
    GLO: '02',
    '9MOBILE': '03',
    AIRTEL: '04'
};

function sanitizeKey(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/[.#$[\]/]/g, '_');
    return cleaned.length >= 6 && cleaned.length <= 128 ? cleaned : null;
}

// Deterministic 26-char reference (satisfies WisePay's 25-30 char requirement)
function makeShortRef(prefix, seed) {
    const cleanPrefix = String(prefix || 'WP').replace(/[^A-Za-z0-9]/g, '').slice(0, 3) || 'WP';
    const hashLen = Math.max(21, 26 - cleanPrefix.length - 1);
    const hash = crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, hashLen);
    return `${cleanPrefix}-${hash}`.slice(0, 30);
}

function parseCsvPins(pinCsv, serialCsv) {
    if (!pinCsv || typeof pinCsv !== 'string') return [];
    const pins = pinCsv.split(',').map(p => p.trim());
    const serials = typeof serialCsv === 'string'
        ? serialCsv.split(',').map(s => s.trim())
        : [];

    return pins
        .map((pin, idx) => ({
            pin,
            serial: serials[idx] || 'N/A'
        }))
        .filter(item => item.pin !== '');
}

function normalizePins(rawPins) {
    if (!Array.isArray(rawPins)) return [];
    return rawPins
        .map(item => ({
            pin: String(item.pin || '').trim(),
            serial: String(item.serial || item.sn || item.sno || 'N/A').trim()
        }))
        .filter(p => p.pin !== '');
}

function isPendingStatus(value) {
    const s = String(value || '').toLowerCase();
    return (
        s === 'processing' ||
        s === 'pending' ||
        s === 'queued' ||
        s === 'request_queued' ||
        s === 'request_processing' ||
        s === 'order_received' ||
        s === 'order_onhold'
    );
}

function resolveClubkonnectCredentials() {
    const rawKey = process.env.CLUBKONNECT_API_KEY?.trim() || '';
    const explicitUserId = process.env.CLUBKONNECT_USER_ID?.trim() || '';

    if (explicitUserId && rawKey) {
        return { userId: explicitUserId, apiKey: rawKey };
    }

    // Optional combined format: USERID:APIKEY
    if (rawKey.includes(':')) {
        const [userId, ...rest] = rawKey.split(':');
        const apiKey = rest.join(':').trim();
        if (userId.trim() && apiKey) {
            return { userId: userId.trim(), apiKey };
        }
    }

    return null;
}

function sanitizeClubkonnectLogPayload(payload) {
    if (!payload) return payload;
    if (typeof payload === 'string') {
        return payload
            .replace(/([?&]APIKey=)[^&]+/gi, '$1[REDACTED]')
            .replace(/([?&]UserID=)[^&]+/gi, '$1[REDACTED]');
    }
    if (typeof payload === 'object') {
        const copy = { ...payload };
        if (copy.APIKey) copy.APIKey = '[REDACTED]';
        if (copy.UserID) copy.UserID = '[REDACTED]';
        return copy;
    }
    return payload;
}

async function refundOnce(db, uid, requestId, totalCost) {
    const idemRef = db.ref(`idempotencyKeys/${requestId}`);
    const lock = await idemRef.child('refunded').transaction(current => {
        if (current === true) return; // already refunded
        return true;
    });

    if (!lock.committed) return false;

    await db.ref(`users/${uid}/balance`).transaction(currentBal => {
        const currentNumericBal = currentBal === null ? 0 : Number(currentBal);
        return (isNaN(currentNumericBal) ? 0 : currentNumericBal) + totalCost;
    });

    return true;
}

async function tryPairGate({ providerId, qty, denomination, reference }) {
    const apiKey = process.env.PAIRGATE_API_KEY?.trim();
    if (!apiKey) {
        const err = new Error('PAIRGATE_API_KEY not configured');
        err.retryable = true;
        throw err;
    }

    const response = await axios.post(
        'https://pairgate.com/api/v1/epin/purchase',
        {
            provider_id: providerId,
            quantity: qty,
            denomination,
            reference
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            timeout: 60000
        }
    );

    const data = response.data || {};
    const pins = normalizePins(data.data?.pins);

    if (isPendingStatus(data.status) || isPendingStatus(data.data?.status)) {
        if (pins.length > 0) return { state: 'completed', pins, providerRef: data.data?.reference || reference };
        return {
            state: 'pending',
            providerRef: data.data?.reference || data.reference || reference,
            message: data.message || 'PairGate transaction is pending'
        };
    }

    const isOk = (data.code === 200 || data.status === 'success' || data.status === true)
        && pins.length > 0;

    if (!isOk) {
        const err = new Error(data.message || data.data?.message || 'PairGate rejected the request');
        err.retryable = true;
        throw err;
    }

    return { state: 'completed', pins, providerRef: data.data?.reference || reference };
}

async function tryWisePay({ networkId, qty, denomination, reference }) {
    const apiKey = process.env.WISEPAY_API_KEY?.trim();
    if (!apiKey) {
        const err = new Error('WISEPAY_API_KEY not configured');
        err.retryable = true;
        throw err;
    }

    const wiseRef = makeShortRef('WP', reference);

    const response = await axios.post(
        'https://wisepay.com.ng/api/live/v1/topup/recharge-card',
        {
            network: networkId,
            denomination: String(denomination),
            quantity: String(qty),
            reference: wiseRef
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            timeout: 60000
        }
    );

    const data = response.data || {};
    const pins = normalizePins(data.data?.pins);

    if (isPendingStatus(data.status) || isPendingStatus(data.data?.status)) {
        if (pins.length > 0) return { state: 'completed', pins, providerRef: wiseRef };
        return {
            state: 'pending',
            providerRef: data.data?.reference || data.reference || wiseRef,
            message: data.data?.message || data.message || 'WisePay transaction is pending'
        };
    }

    if (!(data.status === true && data.code === 200 && pins.length > 0)) {
        const err = new Error(data.data?.message || data.message || 'WisePay rejected the request');
        err.retryable = true;
        throw err;
    }

    return { state: 'completed', pins, providerRef: wiseRef };
}

async function tryVtuNaija({ networkId, qty, denomination, brandName, reference }) {
    const apiKey = process.env.VTUNAIJA_API_KEY?.trim();
    if (!apiKey) {
        const err = new Error('VTUNAIJA_API_KEY not configured');
        err.retryable = true;
        throw err;
    }

    const response = await axios.post(
        'https://vtunaija.com.ng/api/rechargepin/',
        {
            network: networkId,
            network_amount: String(denomination),
            quantity: String(qty),
            name_on_card: brandName,
            'request-id': reference
        },
        {
            headers: {
                Authorization: `Token ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            timeout: 60000
        }
    );

    const data = response.data || {};
    const statusVal = data.status || data.Status;
    const pins = Array.isArray(data.data?.pins)
        ? normalizePins(data.data.pins)
        : parseCsvPins(data.pin, data.serial);

    if (isPendingStatus(statusVal)) {
        if (pins.length > 0) {
            return {
                state: 'completed',
                pins,
                providerRef: data.id || data.ident || data.transaction_internal_id || reference
            };
        }
        return {
            state: 'pending',
            providerRef: data.id || data.ident || data.transaction_internal_id || reference,
            message: data.api_response || 'Pending Recharge Card Purchase, transaction pending'
        };
    }

    const statusStr = String(statusVal || '').toLowerCase();
    const isSuccess = statusStr === 'success' || statusStr === 'successful';

    if (!isSuccess || pins.length === 0) {
        const err = new Error(data.message || data.api_response || 'VTU Naija rejected the request');
        err.retryable = true;
        throw err;
    }

    return {
        state: 'completed',
        pins,
        providerRef: data.id || data.ident || data.transaction_internal_id || reference
    };
}

async function tryClubkonnect({ networkId, qty, denomination, reference }) {
    const creds = resolveClubkonnectCredentials();
    if (!creds) {
        const err = new Error('CLUBKONNECT_USER_ID or CLUBKONNECT_API_KEY not configured');
        err.retryable = true;
        throw err;
    }

    const response = await axios.get('https://www.nellobytesystems.com/APIEPINV1.asp', {
        params: {
            UserID: creds.userId,
            APIKey: creds.apiKey,
            MobileNetwork: networkId,
            Value: String(denomination),
            Quantity: String(qty),
            RequestID: reference
        },
        timeout: 60000
    });

    const data = response.data || {};
    console.error('Clubkonnect raw response:', JSON.stringify(sanitizeClubkonnectLogPayload(data)));

    const statusVal = data.status || data.Status || data.orderstatus;
    const providerRef = String(data.ORDER_ID || data.orderid || reference);

    const rawList = Array.isArray(data.TXN_EPIN)
        ? data.TXN_EPIN
        : Array.isArray(data.data?.pins)
            ? data.data.pins
            : [];
    const pins = normalizePins(rawList);

    if (pins.length > 0) {
        return { state: 'completed', pins, providerRef };
    }

    if (isPendingStatus(statusVal)) {
        return {
            state: 'pending',
            providerRef,
            message: data.orderremark || data.message || 'Clubkonnect transaction is pending'
        };
    }

    const reason =
        data.message ||
        data.orderremark ||
        data.status ||
        data.Status ||
        (typeof data === 'string' ? data : JSON.stringify(sanitizeClubkonnectLogPayload(data)));

    const err = new Error(`Clubkonnect rejected the request: ${reason}`);
    err.retryable = true;
    throw err;
}

// Handles: POST /api/rechargepin/generate
router.post('/generate', async (req, res) => {
    const { uid, network, amount, qty, brandName, idempotencyKey, requestId: bodyReqId } = req.body;
    const parsedAmt = parseFloat(amount);
    const parsedQty = parseInt(qty, 10);
    const totalCost = parsedAmt * parsedQty;
    const finalBrandValue = brandName || 'Dnezerlinks';

    if (!uid || !network || isNaN(parsedAmt) || isNaN(parsedQty) || parsedQty < 1) {
        return res.status(400).json({
            success: false,
            error: 'Invalid request. Please check your details.'
        });
    }

    const upperNetwork = String(network).toUpperCase();
    const pairgateProviderId = PAIRGATE_NETWORK_MAP[upperNetwork];
    const wiseNetworkId = WISE_NETWORK_MAP[upperNetwork];
    const vtuNaijaNetworkId = VTUNAIJA_NETWORK_MAP[upperNetwork];
    const clubkonnectNetworkId = CLUBKONNECT_NETWORK_MAP[upperNetwork];

    if (!pairgateProviderId || !wiseNetworkId || !vtuNaijaNetworkId || !clubkonnectNetworkId) {
        return res.status(400).json({
            success: false,
            error: 'Unsupported network selected.'
        });
    }

    const clientKey = sanitizeKey(idempotencyKey || req.get('Idempotency-Key') || bodyReqId);
    const requestId = clientKey
        ? `${uid}__${clientKey}`
        : `${uid}-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    const db = admin.database();
    const userRef = db.ref(`users/${uid}`);
    const idemRef = db.ref(`idempotencyKeys/${requestId}`);

    let balanceDeducted = false;

    try {
        // 1. Claim idempotency record before charging
        const claim = await idemRef.transaction(current => {
            if (current !== null) return; // already claimed or completed
            return {
                uid,
                state: 'in_progress',
                amount: totalCost,
                createdAt: Date.now()
            };
        });

        if (!claim.committed) {
            const snap = await idemRef.once('value');
            const record = snap.val() || {};

            if (record.state === 'completed' && record.response) {
                return res.status(record.httpStatus || 200).json(record.response);
            }
            if (record.state === 'pending' && record.response) {
                return res.status(record.httpStatus || 202).json(record.response);
            }
            if (record.state === 'failed' && record.response) {
                return res.status(record.httpStatus || 400).json(record.response);
            }
            return res.status(409).json({
                success: false,
                status: 'in_progress',
                reference: requestId,
                error: 'A request with this reference is already being processed.'
            });
        }

        // 2. Pre-check & deduct balance atomically
        const balSnap = await userRef.child('balance').once('value');
        const liveServerBalance = balSnap.val();

        if (liveServerBalance === null) {
            const failPayload = {
                success: false,
                error: 'Unable to process request at the moment. Please try again.'
            };
            await idemRef.update({ state: 'failed', httpStatus: 400, response: failPayload, updatedAt: Date.now() });
            return res.status(400).json(failPayload);
        }

        const transactionResult = await userRef.child('balance').transaction(currentBal => {
            const base = currentBal === null ? Number(liveServerBalance) : Number(currentBal);
            if (isNaN(base) || base < totalCost) {
                return; // abort
            }
            return base - totalCost;
        });

        if (!transactionResult.committed) {
            const failPayload = {
                success: false,
                error: `Insufficient Balance. You need ₦${totalCost.toLocaleString()}`
            };
            await idemRef.update({ state: 'failed', httpStatus: 400, response: failPayload, updatedAt: Date.now() });
            return res.status(400).json(failPayload);
        }
        balanceDeducted = true;

        // 3. Route providers by quantity (VTU Naija kept for qty > 9; Clubkonnect as final fallback)
        const providerQueue = parsedQty > 9
            ? ['VTUNaija', 'PairGate', 'WisePay', 'Clubkonnect']
            : ['PairGate', 'WisePay', 'Clubkonnect'];

        const runners = {
            VTUNaija: () => tryVtuNaija({
                networkId: vtuNaijaNetworkId,
                qty: parsedQty,
                denomination: parsedAmt,
                brandName: finalBrandValue,
                reference: requestId
            }),
            PairGate: () => tryPairGate({
                providerId: pairgateProviderId,
                qty: parsedQty,
                denomination: parsedAmt,
                reference: requestId
            }),
            WisePay: () => tryWisePay({
                networkId: wiseNetworkId,
                qty: parsedQty,
                denomination: parsedAmt,
                reference: requestId
            }),
            Clubkonnect: () => tryClubkonnect({
                networkId: clubkonnectNetworkId,
                qty: parsedQty,
                denomination: parsedAmt,
                reference: requestId
            })
        };

        let result = null;
        let providerUsed = null;

        for (const providerName of providerQueue) {
            try {
                const outcome = await runners[providerName]();
                providerUsed = providerName;

                if (outcome.state === 'pending') {
                    result = outcome;
                    break; // do NOT fall through to another provider on pending
                }

                result = outcome;
                break;
            } catch (err) {
                console.error(`🔥 ${providerName} failed:`, err.message);
                if (err.response && providerName !== 'Clubkonnect') {
                    console.error(`${providerName} status:`, err.response.status);
                    console.error(`${providerName} response:`, JSON.stringify(err.response.data, null, 2));
                }
            }
        }

        // 4. Handle pending provider response (keep balance held, do not refund)
        if (result && result.state === 'pending') {
            const txRef = db.ref(`transactions/${uid}`).push();
            await txRef.set({
                type: 'debit',
                service: 'Recharge PIN',
                description: `${network} ₦${parsedAmt} x ${parsedQty}`,
                amount: totalCost,
                status: 'pending',
                timestamp: Date.now(),
                date: new Date().toLocaleString(),
                reference: requestId,
                providerRef: result.providerRef,
                brandName: finalBrandValue,
                network,
                provider: providerUsed
            });

            const pendingPayload = {
                success: false,
                status: 'pending',
                reference: requestId,
                message: 'Your PIN generation is pending confirmation. Your balance is held and will not be double-charged.'
            };

            await idemRef.update({
                state: 'pending',
                httpStatus: 202,
                txKey: txRef.key,
                provider: providerUsed,
                providerRef: result.providerRef,
                response: pendingPayload,
                updatedAt: Date.now()
            });

            return res.status(202).json(pendingPayload);
        }

        // 5. All providers failed -> refund once
        if (!result || result.state !== 'completed') {
            await refundOnce(db, uid, requestId, totalCost);

            const failPayload = {
                success: false,
                error: 'Unable to generate PINs at the moment. Your funds have been refunded. Please try again later.'
            };

            await idemRef.update({
                state: 'failed',
                httpStatus: 502,
                refunded: true,
                response: failPayload,
                updatedAt: Date.now()
            });

            return res.status(502).json(failPayload);
        }

        // 6. Completed -> log transaction & cache idempotent response
        const txRef = db.ref(`transactions/${uid}`).push();
        await txRef.set({
            type: 'debit',
            service: 'Recharge PIN',
            description: `${network} ₦${parsedAmt} x ${parsedQty}`,
            amount: totalCost,
            status: 'successful',
            timestamp: Date.now(),
            date: new Date().toLocaleString(),
            reference: requestId,
            providerRef: result.providerRef,
            pins: result.pins,
            brandName: finalBrandValue,
            network,
            provider: providerUsed
        });

        const successPayload = {
            success: true,
            message: 'PINs Generated Successfully!',
            reference: requestId,
            pins: result.pins,
            network,
            amount: parsedAmt,
            brandName: finalBrandValue
            // provider intentionally hidden from user
        };

        await idemRef.update({
            state: 'completed',
            httpStatus: 200,
            txKey: txRef.key,
            provider: providerUsed,
            providerRef: result.providerRef,
            response: successPayload,
            updatedAt: Date.now()
        });

        return res.status(200).json(successPayload);
    } catch (rootError) {
        console.error('Critical System failure:', rootError);

        if (balanceDeducted) {
            await idemRef.update({
                state: 'pending_review',
                updatedAt: Date.now()
            }).catch(() => {});
        } else {
            await idemRef.remove().catch(() => {});
        }

        return res.status(500).json({
            success: false,
            reference: requestId,
            error: 'Something went wrong. Please try again later.'
        });
    }
});

module.exports = router;

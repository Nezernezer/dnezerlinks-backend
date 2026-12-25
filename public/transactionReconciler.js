const admin = require('firebase-admin');
const axios = require('axios');

let loopStarted = false;

function normalizePins(rawPins) {
    if (!Array.isArray(rawPins)) return [];
    return rawPins
        .map(item => {
            if (typeof item === 'string') {
                return { pin: item.trim(), serial: 'N/A' };
            }
            return {
                pin: String(item.pin || item.pin_code || item.epin || item.voucher || '').trim(),
                serial: String(item.serial || item.serial_number || item.sn || item.sno || 'N/A').trim(),
                ...(item.denomination !== undefined ? { denomination: Number(item.denomination) } : {})
            };
        })
        .filter(p => p.pin !== '');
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

function resolveClubkonnectCredentials() {
    const rawKey = process.env.CLUBKONNECT_API_KEY?.trim() || '';
    const explicitUserId = process.env.CLUBKONNECT_USER_ID?.trim() || '';

    if (explicitUserId && rawKey) {
        return { userId: explicitUserId, apiKey: rawKey };
    }

    if (rawKey.includes(':')) {
        const [userId, ...rest] = rawKey.split(':');
        const apiKey = rest.join(':').trim();
        if (userId.trim() && apiKey) {
            return { userId: userId.trim(), apiKey };
        }
    }

    return null;
}

function normalizeNetworkCode(raw) {
    const val = String(raw || '').trim().toUpperCase();
    if (val === '01' || val === '1' || val === 'MTN') return 'MTN';
    if (val === '02' || val === '2' || val === 'GLO') return 'GLO';
    if (val === '03' || val === '3' || val === 'AIRTEL') return 'AIRTEL';
    if (val === '04' || val === '4' || val === '9MOBILE' || val === 'ETISALAT') return '9MOBILE';
    return val || 'N/A';
}

function inferServiceCategory(rawService, desc, pins) {
    const s = String(rawService || '').toUpperCase();
    const d = String(desc || '').toUpperCase();

    if (Array.isArray(pins) && pins.length > 0) return 'Recharge PIN';
    if (s.includes('EXAM') || s.includes('WAEC') || s.includes('NECO') || s.includes('NABTEB') || s.includes('JAMB') || s.includes('NBAIS')) {
        return rawService || 'Exam PIN';
    }
    if (s.includes('RECHARGE') || s.includes('EPIN') || d.includes('RECHARGE PIN') || d.includes('VOUCHER')) {
        return 'Recharge PIN';
    }
    if (s.includes('AIRTIME') || d.includes('AIRTIME')) return 'Airtime Top-up';
    if (s.includes('DATA') || d.includes('DATA')) return 'Data Bundle';
    if (s.includes('CABLE') || s.includes('TV') || d.includes('GOTV') || d.includes('DSTV')) return 'Cable TV Sub';
    if (s.includes('SMS') || d.includes('SMS')) return 'Sms';
    if (s.includes('TRANSFER') || d.includes('TRANSFER')) return 'Wallet Transfer';
    if (s.includes('FUND') || d.includes('DEPOSIT')) return 'Wallet Funding';
    return rawService || 'Transaction Ledger';
}

function extractPinsFromClubkonnect(data) {
    if (!data || typeof data !== 'object') return [];
    if (Array.isArray(data.TXN_EPIN)) return normalizePins(data.TXN_EPIN);
    if (Array.isArray(data.data?.pins)) return normalizePins(data.data.pins);
    if (Array.isArray(data.cards)) return normalizePins(data.cards);
    return parseCsvPins(data.pin || data.PIN, data.serial || data.SERIAL);
}

async function refundOnce(db, uid, requestId, totalCost) {
    const idemRef = db.ref(`idempotencyKeys/${requestId}`);
    const lock = await idemRef.child('refunded').transaction(current => {
        if (current === true) return;
        return true;
    });

    if (!lock.committed) return false;

    await db.ref(`users/${uid}/balance`).transaction(currentBal => {
        const currentNumericBal = currentBal === null ? 0 : Number(currentBal);
        return (isNaN(currentNumericBal) ? 0 : currentNumericBal) + Number(totalCost || 0);
    });

    return true;
}

async function enqueuePendingTransaction(db, job) {
    if (!job || !job.requestId || !job.uid) return;
    const record = {
        uid: job.uid,
        requestId: job.requestId,
        service: job.service || 'General',
        provider: job.provider || 'Unknown',
        providerRef: job.providerRef || job.requestId,
        totalCost: Number(job.totalCost || 0),
        txKey: job.txKey || null,
        network: job.network || null,
        amount: Number(job.amount || 0),
        qty: Number(job.qty || 1),
        brandName: job.brandName || null,
        description: job.description || null,
        meta: job.meta || null,
        createdAt: job.createdAt || Date.now(),
        lastCheckedAt: 0,
        attempts: 0
    };

    await db.ref(`pendingTransactions/${job.requestId}`).set(record);
    if (record.service === 'Recharge PIN') {
        await db.ref(`pendingPins/${job.requestId}`).set(record);
    }
}

async function removePendingRecord(db, requestId) {
    await Promise.all([
        db.ref(`pendingTransactions/${requestId}`).remove().catch(() => {}),
        db.ref(`pendingPins/${requestId}`).remove().catch(() => {})
    ]);
}

async function finalizeCompletedTransaction(db, requestId, job, extra = {}) {
    const { uid, txKey, service, provider, providerRef, network, amount, brandName, totalCost } = job;
    const normalizedPins = Array.isArray(extra.pins) ? normalizePins(extra.pins) : [];
    const finalRef = extra.providerRef || providerRef || requestId;

    const txUpdate = {
        status: 'successful',
        providerRef: finalRef,
        reconciledAt: Date.now()
    };
    if (normalizedPins.length > 0) {
        txUpdate.pins = normalizedPins;
    }

    if (txKey) {
        const snap = await db.ref(`transactions/${uid}/${txKey}`).once('value');
        if (snap.exists()) {
            await db.ref(`transactions/${uid}/${txKey}`).update(txUpdate);
        } else {
            await db.ref(`transactions/${uid}`).push({
                type: 'debit',
                service: service || 'Recharge PIN',
                description: job.description || `${network || service || 'TXN'} ₦${amount || totalCost || 0}`,
                amount: Number(totalCost || amount || 0),
                status: 'successful',
                timestamp: Date.now(),
                date: new Date().toLocaleString(),
                reference: requestId,
                providerRef: finalRef,
                ...(normalizedPins.length > 0 ? { pins: normalizedPins } : {}),
                ...(brandName ? { brandName } : {}),
                ...(network ? { network } : {}),
                provider: provider || 'Unknown',
                reconciledAt: Date.now()
            });
        }
    }

    const successPayload = extra.responsePayload || {
        success: true,
        message: normalizedPins.length > 0 ? 'PINs Generated Successfully!' : 'Transaction Completed Successfully!',
        reference: requestId,
        ...(normalizedPins.length > 0 ? { pins: normalizedPins } : {}),
        ...(network ? { network } : {}),
        ...(amount !== undefined ? { amount: Number(amount) } : {}),
        ...(brandName ? { brandName } : {})
    };

    await db.ref(`idempotencyKeys/${requestId}`).update({
        state: 'completed',
        httpStatus: 200,
        provider: provider || 'Unknown',
        providerRef: finalRef,
        response: successPayload,
        updatedAt: Date.now()
    });

    await removePendingRecord(db, requestId);
    return true;
}

async function finalizeFailedTransaction(db, requestId, job, reason) {
    const { uid, txKey, totalCost } = job;
    const refunded = await refundOnce(db, uid, requestId, totalCost);

    if (txKey) {
        await db.ref(`transactions/${uid}/${txKey}`).update({
            status: 'failed',
            failureReason: reason || 'Confirmed failed by provider',
            reconciledAt: Date.now()
        }).catch(() => {});
    }

    const failPayload = {
        success: false,
        reference: requestId,
        error: 'Unable to complete transaction at the moment. Your funds have been refunded. Please try again later.'
    };

    await db.ref(`idempotencyKeys/${requestId}`).update({
        state: 'failed',
        httpStatus: 502,
        refunded: true,
        refundAppliedNow: refunded,
        response: failPayload,
        updatedAt: Date.now()
    });

    await removePendingRecord(db, requestId);
}

async function queryClubkonnect(job, requestId) {
    const creds = resolveClubkonnectCredentials();
    if (!creds) return { state: 'pending' };

    const params = {
        UserID: creds.userId,
        APIKey: creds.apiKey
    };
    if (job.providerRef && job.providerRef !== requestId) {
        params.OrderID = job.providerRef;
    } else {
        params.RequestID = requestId;
    }

    const res = await axios.get('https://www.nellobytesystems.com/APIQueryV1.asp', {
        params,
        timeout: 25000
    });

    const data = res.data || {};
    const pins = extractPinsFromClubkonnect(data);

    if (pins.length > 0) {
        return {
            state: 'completed',
            pins,
            providerRef: String(data.ORDER_ID || data.orderid || job.providerRef || requestId)
        };
    }

    const statusText = `${data.status || ''} ${data.Status || ''} ${data.orderstatus || ''} ${data.orderremark || ''} ${data.message || ''}`.toLowerCase();
    if (
        statusText.includes('order_cancelled') ||
        statusText.includes('cancelled') ||
        statusText.includes('refund') ||
        statusText.includes('failed')
    ) {
        return { state: 'failed', reason: data.orderremark || data.message || 'Clubkonnect cancelled/failed' };
    }

    if (statusText.includes('completed') || statusText.includes('delivered') || statusText.includes('successful')) {
        return {
            state: 'completed',
            pins: [],
            providerRef: String(data.ORDER_ID || data.orderid || job.providerRef || requestId)
        };
    }

    return { state: 'pending' };
}

async function recoverClubkonnectOrderById({
    uid,
    orderId,
    requestId = '',
    service = '',
    network = '',
    amount = 0,
    pinAmount = 0,
    description = '',
    targetDetails = '',
    brandName = 'DNEZERLINKS',
    txKey = ''
}) {
    if (!uid) throw new Error('Missing uid');
    const cleanOrderId = String(orderId || requestId || '').trim();
    if (!cleanOrderId) throw new Error('Missing orderId');

    const creds = resolveClubkonnectCredentials();
    if (!creds) throw new Error('Clubkonnect credentials not configured on server');

    const queryParams = {
        UserID: creds.userId,
        APIKey: creds.apiKey
    };
    if (/^\d+$/.test(cleanOrderId) && !requestId) {
        queryParams.OrderID = cleanOrderId;
    } else if (requestId) {
        queryParams.RequestID = String(requestId).trim();
    } else {
        queryParams.OrderID = cleanOrderId;
    }

    let res = await axios.get('https://www.nellobytesystems.com/APIQueryV1.asp', {
        params: queryParams,
        timeout: 25000
    });
    let data = res.data || {};
    console.log('CK_QUERY_RAW:', cleanOrderId, JSON.stringify(data));

    let pins = extractPinsFromClubkonnect(data);
    let statusTextRaw = String(data.status || data.Status || data.orderstatus || '').trim();
    let statusLower = `${statusTextRaw} ${data.orderremark || ''} ${data.message || ''}`.toLowerCase();

    const looksMissing = !data || Object.keys(data).length === 0 || /invalid|not found|no record/i.test(statusLower);
    if (looksMissing && queryParams.OrderID && !requestId) {
        res = await axios.get('https://www.nellobytesystems.com/APIQueryV1.asp', {
            params: {
                UserID: creds.userId,
                APIKey: creds.apiKey,
                RequestID: cleanOrderId
            },
            timeout: 25000
        });
        data = res.data || {};
        console.log('CK_QUERY_REQID_FALLBACK:', cleanOrderId, JSON.stringify(data));
        pins = extractPinsFromClubkonnect(data);
        statusTextRaw = String(data.status || data.Status || data.orderstatus || '').trim();
        statusLower = `${statusTextRaw} ${data.orderremark || ''} ${data.message || ''}`.toLowerCase();
    }

    const isFailed =
        statusLower.includes('order_cancelled') ||
        statusLower.includes('cancelled') ||
        statusLower.includes('refund') ||
        statusLower.includes('failed');

    const isCompleted =
        !isFailed && (
            pins.length > 0 ||
            String(data.statuscode) === '200' ||
            statusLower.includes('completed') ||
            statusLower.includes('delivered') ||
            statusLower.includes('successful')
        );

    const db = admin.database();
    const safeKey = String(txKey || cleanOrderId).replace(/[.#$[\]]/g, '_');
    const txRef = db.ref(`transactions/${uid}/${safeKey}`);
    const snap = await txRef.once('value');
    const existing = snap.exists() ? snap.val() : {};

    const resolvedDescription = existing.description || description || data.orderremark || data.remark || `Order ${cleanOrderId}`;
    const resolvedService = existing.service || inferServiceCategory(service || data.ordertype, resolvedDescription, pins);
    const resolvedNetwork = existing.network || normalizeNetworkCode(network || data.mobilenetwork || data.network);
    const resolvedAmount = Number(amount || data.amountcharged || data.amount || existing.amount || 0);
    const resolvedTarget = existing.target_details || targetDetails || data.mobilenumber || data.mobile_number || 'N/A';
    const resolvedRef = String(requestId || data.requestid || data.REQUEST_ID || existing.reference || cleanOrderId);
    const resolvedProviderRef = String(data.ORDER_ID || data.orderid || cleanOrderId);

    const examPin = String(data.pin || data.voucher_pin || existing.pin || '').trim();
    const examSerial = String(data.serial || data.voucher_serial || existing.serial || '').trim();
    const resolvedPins = pins.length > 0 ? pins : (Array.isArray(existing.pins) ? existing.pins : []);

    const record = {
        ...existing,
        type: existing.type || 'debit',
        service: resolvedService,
        network: resolvedNetwork,
        target_details: resolvedTarget,
        description: resolvedDescription,
        amount: resolvedAmount,
        status: isFailed ? 'failed' : (isCompleted ? 'successful' : (existing.status || statusTextRaw || 'pending')),
        timestamp: existing.timestamp || Date.now(),
        date: existing.date || new Date().toLocaleString(),
        reference: resolvedRef,
        orderId: cleanOrderId,
        providerRef: resolvedProviderRef,
        provider: existing.provider || 'Clubkonnect',
        reconciledAt: Date.now(),
        ...(brandName ? { brandName: existing.brandName || brandName } : {}),
        ...(resolvedPins.length > 0 ? {
            pins: resolvedPins,
            pinAmount: Number(pinAmount || existing.pinAmount || (resolvedAmount / resolvedPins.length) || 0)
        } : {}),
        ...(resolvedService.toUpperCase().includes('EXAM') && examPin ? {
            pin: examPin,
            ...(examSerial ? { serial: examSerial } : {})
        } : {})
    };

    await txRef.set(record);

    const lookupId = resolvedRef || cleanOrderId;
    await removePendingRecord(db, lookupId);
    if (cleanOrderId !== lookupId) {
        await removePendingRecord(db, cleanOrderId);
    }

    return record;
}

async function queryPairGate(job, requestId) {
    const apiKey = process.env.PAIRGATE_API_KEY?.trim();
    if (!apiKey) return { state: 'pending' };

    const refCode = job.providerRef || requestId;
    const res = await axios.get('https://pairgate.com/api/v1/transaction/status', {
        params: { reference_code: refCode },
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Cache-Control': 'no-cache'
        },
        timeout: 25000
    });

    const data = res.data || {};
    const payload = data.data || {};
    const status = String(payload.status || data.status || '').toLowerCase();
    const pins = normalizePins(payload.pins || data.pins || []);

    if (status === 'successful' || status === 'success' || status === 'completed') {
        return {
            state: 'completed',
            pins,
            providerRef: String(payload.reference || refCode)
        };
    }

    if (status === 'failed' || status === 'reversed' || status === 'cancelled') {
        return { state: 'failed', reason: payload.message || data.message || 'PairGate failed' };
    }

    return { state: 'pending' };
}

async function queryVtuNaija(job, requestId) {
    const apiKey = process.env.VTUNAIJA_API_KEY?.trim();
    if (!apiKey) return { state: 'pending' };

    const res = await axios.get('https://vtunaija.com.ng/api/transactionquery/index.php', {
        params: { 'request-id': requestId },
        headers: {
            Authorization: `Token ${apiKey}`,
            'Content-Type': 'application/json'
        },
        timeout: 25000
    });

    const data = res.data || {};
    const inner = data.data || {};
    const status = String(inner.status || data.Status || data.status || '').toLowerCase();
    const pins = Array.isArray(inner.pins)
        ? normalizePins(inner.pins)
        : parseCsvPins(inner.pin || data.pin, inner.serial || data.serial);

    if (status === 'successful' || status === 'success' || status === 'completed') {
        return {
            state: 'completed',
            pins,
            providerRef: String(inner.transaction_id || data.id || requestId)
        };
    }

    if (status === 'failed' || status === 'fail' || String(data.message || '').toLowerCase().includes('no transaction was found')) {
        return { state: 'failed', reason: data.message || inner.api_response || 'VTU Naija failed' };
    }

    return { state: 'pending' };
}

async function reconcilePendingTransactions({ maxAgeForExplicitFailMs = 15 * 60 * 1000, maxJobsPerRun = 25 } = {}) {
    const db = admin.database();
    const [txSnap, pinSnap] = await Promise.all([
        db.ref('pendingTransactions').limitToFirst(maxJobsPerRun).once('value'),
        db.ref('pendingPins').limitToFirst(maxJobsPerRun).once('value')
    ]);

    const merged = new Map();
    if (pinSnap.exists()) {
        for (const [k, v] of Object.entries(pinSnap.val() || {})) merged.set(k, v);
    }
    if (txSnap.exists()) {
        for (const [k, v] of Object.entries(txSnap.val() || {})) merged.set(k, v);
    }

    if (merged.size === 0) {
        return { checked: 0, completed: 0, failed: 0, stillPending: 0 };
    }

    let completed = 0;
    let failed = 0;
    let stillPending = 0;

    for (const [requestId, job] of merged.entries()) {
        const ageMs = Date.now() - Number(job.createdAt || Date.now());
        let outcome = { state: 'pending' };

        try {
            const provider = String(job.provider || '');
            if (provider === 'Clubkonnect') {
                outcome = await queryClubkonnect(job, requestId);
            } else if (provider === 'PairGate') {
                outcome = await queryPairGate(job, requestId);
            } else if (provider === 'VTUNaija') {
                outcome = await queryVtuNaija(job, requestId);
            } else {
                outcome = { state: 'pending' };
            }
        } catch (err) {
            console.error(`Reconcile error for ${requestId} (${job.provider}):`, err.message);
            await db.ref(`pendingTransactions/${requestId}`).update({
                lastCheckedAt: Date.now(),
                attempts: Number(job.attempts || 0) + 1
            }).catch(() => {});
            stillPending++;
            continue;
        }

        if (outcome.state === 'completed') {
            await finalizeCompletedTransaction(db, requestId, job, {
                pins: outcome.pins,
                providerRef: outcome.providerRef
            });
            completed++;
        } else if (outcome.state === 'failed' && ageMs >= maxAgeForExplicitFailMs) {
            await finalizeFailedTransaction(db, requestId, job, outcome.reason);
            failed++;
        } else {
            await db.ref(`pendingTransactions/${requestId}`).update({
                lastCheckedAt: Date.now(),
                attempts: Number(job.attempts || 0) + 1
            }).catch(() => {});
            stillPending++;
        }
    }

    return { checked: merged.size, completed, failed, stillPending };
}

function startReconcilerLoop({ intervalMs = 180000 } = {}) {
    if (loopStarted) return;
    loopStarted = true;
    setInterval(() => {
        reconcilePendingTransactions().catch(err => {
            console.error('Transaction reconciler loop error:', err.message);
        });
    }, intervalMs);
}

module.exports = {
    normalizePins,
    parseCsvPins,
    resolveClubkonnectCredentials,
    refundOnce,
    enqueuePendingTransaction,
    removePendingRecord,
    finalizeCompletedTransaction,
    finalizeFailedTransaction,
    reconcilePendingTransactions,
    startReconcilerLoop,
    recoverClubkonnectOrderById
};

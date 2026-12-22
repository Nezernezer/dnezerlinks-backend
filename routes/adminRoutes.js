const express = require('express');
const router = express.Router();
const axios = require('axios');
const admin = require('firebase-admin');
const {
    SUPPORT_ERROR_MESSAGE,
    isRestrictedUser,
    getRestrictionState,
    formatSuspensionDuration,
    evaluateUserActivityGuard,
    checkUserActivityGuard
} = require('../userActivityGuard');

// Securely targets the environment variable saved inside the Render dashboard panel
const MASTER_ADMIN_UID = process.env.MASTER_ADMIN_UID;

/**
 * Computes which buttons on /admin/index.html should be visible
 * based on whether the user is Master or which individual roles are selected.
 */
function buildHubButtons(isMaster, roles = {}) {
    if (isMaster) {
        return {
            verifications: true, // Manage Verifications (users.html)
            wallet: true,        // Wallet Manager (wallet.html)
            broadcast: true,     // Broadcast & Marquee (broadcast.html)
            history: true,       // Transaction History (history.html)
            roles: true,         // Admin Privileges (adminroles.html)
            audit: true,         // Audit History (audit.html)
            acts: true,          // Admin Acts (adminactivity.html)
            balances: true       // Master balances (balance.html)
        };
    }

    const hasUserMgmtRole = Boolean(
        roles.canVerifyKyc ||
        roles.canDeleteUsers ||
        roles.canResetPin ||
        roles.canResetPassword ||
        roles.canResetProfile ||
        roles.canResetKyc ||
        roles.canBlockUsers ||
        roles.canSuspendUsers ||
        roles.canFreezeActivities
    );

    return {
        verifications: hasUserMgmtRole,
        wallet: Boolean(roles.canManageWallets),
        broadcast: Boolean(roles.canBroadcast),
        history: Boolean(roles.canViewHistory || roles.canManageWallets || roles.canVerifyKyc),
        roles: false,
        audit: false,
        acts: false,
        balances: false
    };
}

/**
 * Verifies the Firebase ID token and resolves admin status, roles, and allowed hub buttons.
 * Enforces block, suspension, and silent freeze restrictions on admin accounts as well.
 */
async function resolveAdminContext(req) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return { ok: false, status: 401, error: "Missing authorization token." };
    }

    const idToken = authHeader.split('Bearer ')[1];
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    const uid = decodedToken.uid;

    const [roleSnap, userSnap] = await Promise.all([
        admin.database().ref(`admin_roles/${uid}`).once('value'),
        admin.database().ref(`users/${uid}`).once('value')
    ]);

    const roles = roleSnap.val() || {};
    const user = userSnap.val() || {};

    if (isRestrictedUser(user)) {
        return { ok: false, status: 403, error: SUPPORT_ERROR_MESSAGE };
    }

    const isPrimaryMaster = uid === MASTER_ADMIN_UID;
    const isMaster = isPrimaryMaster || roles.isMaster === true;
    const hasAnyRole = Object.values(roles).some(val => val === true);
    const isAdmin = isMaster || hasAnyRole;
    const buttons = buildHubButtons(isMaster, roles);

    return {
        ok: true,
        uid,
        isPrimaryMaster,
        isMaster,
        isAdmin,
        roles,
        buttons
    };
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

// POST /api/admin/check-session
router.post('/check-session', async (req, res) => {
    try {
        const authHeader = req.headers.authorization || '';
        if (!authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ success: false, error: 'Missing authorization token.' });
        }

        const decoded = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1].trim());
        const snap = await admin.database().ref(`users/${decoded.uid}`).once('value');
        const user = snap.val();

        if (!user) {
            return res.status(404).json({ success: false, error: 'User record not found.' });
        }

        const state = getRestrictionState(user);

        if (state.type === 'blocked') {
            return res.status(403).json({
                success: false,
                allowed: false,
                forceLogout: true,
                code: 'ACCOUNT_BLOCKED',
                reason: state.reason,
                error: state.error
            });
        }

        if (state.type === 'suspended') {
            return res.status(403).json({
                success: false,
                allowed: false,
                forceLogout: false,
                code: 'ACCOUNT_SUSPENDED',
                suspendedUntil: state.suspendedUntil || null,
                reason: state.reason,
                error: state.error
            });
        }

        return res.status(200).json({
            success: true,
            allowed: true,
            forceLogout: false,
            code: state.restricted ? state.code : 'ACTIVE',
            frozen: Boolean(user.activities_frozen === true),
            reason: state.reason,
            error: state.restricted ? state.error : null
        });
    } catch (err) {
        console.error('check-session error:', err.message);
        return res.status(500).json({ success: false, error: SUPPORT_ERROR_MESSAGE });
    }
});

// POST /api/admin/moderation
// actions: 'block' | 'unblock' | 'suspend' | 'unsuspend' | 'freeze' | 'unfreeze'
router.post('/moderation', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ success: false, error: ctx.error });
        }

        const { targetUid, action, reason, durationMs, durationLabel } = req.body || {};
        const cleanAction = String(action || '').trim().toLowerCase();
        const cleanReason = String(reason || '').trim();

        const roleMap = {
            block: ctx.roles.canBlockUsers,
            unblock: ctx.roles.canBlockUsers,
            suspend: ctx.roles.canSuspendUsers,
            unsuspend: ctx.roles.canSuspendUsers,
            freeze: ctx.roles.canFreezeActivities,
            unfreeze: ctx.roles.canFreezeActivities
        };

        if (!Object.prototype.hasOwnProperty.call(roleMap, cleanAction)) {
            return res.status(400).json({ success: false, error: 'Invalid moderation action.' });
        }
        if (!ctx.isMaster && !roleMap[cleanAction]) {
            return res.status(403).json({ success: false, error: 'Access denied.' });
        }
        if (!targetUid || String(targetUid).includes('.')) {
            return res.status(400).json({ success: false, error: 'Invalid targetUid.' });
        }

        const needsReason = ['block', 'suspend', 'freeze'].includes(cleanAction);
        if (needsReason && !cleanReason) {
            return res.status(400).json({ success: false, error: 'A reason is required for this action.' });
        }

        const userRef = admin.database().ref(`users/${targetUid}`);
        const snap = await userRef.once('value');
        const currentUser = snap.val();
        if (!currentUser) {
            return res.status(404).json({ success: false, error: 'Target user not found.' });
        }

        const now = Date.now();
        let updates = {};

        if (cleanAction === 'block') {
            updates = {
                account_status: 'blocked',
                activities_frozen: true,
                blocked_at: now,
                frozen_at: currentUser.frozen_at || now,
                restriction_reason: cleanReason,
                block_reason: cleanReason
            };
            await admin.auth().updateUser(targetUid, { disabled: true }).catch((e) => {
                console.warn('Auth disable warning:', e.message);
            });
        } else if (cleanAction === 'unblock') {
            updates = {
                account_status: 'active',
                activities_frozen: false,
                suspended_until: null,
                suspension_duration_label: null,
                restriction_reason: null,
                block_reason: null,
                suspension_reason: null,
                freeze_reason: null,
                blocked_at: null,
                suspended_at: null,
                frozen_at: null
            };
            await admin.auth().updateUser(targetUid, { disabled: false }).catch((e) => {
                console.warn('Auth enable warning:', e.message);
            });
        } else if (cleanAction === 'suspend') {
            const ms = Number(durationMs || 0);
            if (!Number.isFinite(ms) || ms <= 0) {
                return res.status(400).json({ success: false, error: 'Valid suspension durationMs is required.' });
            }
            const suspendedUntil = now + ms;
            const computedLabel = String(durationLabel || '').trim() || formatSuspensionDuration(suspendedUntil, now);
            updates = {
                account_status: 'suspended',
                suspended_at: now,
                suspended_until: suspendedUntil,
                suspension_duration_label: computedLabel,
                restriction_reason: cleanReason,
                suspension_reason: cleanReason
            };
        } else if (cleanAction === 'unsuspend') {
            updates = {
                account_status: currentUser.activities_frozen === true ? 'frozen' : 'active',
                suspended_until: null,
                suspension_duration_label: null,
                suspension_reason: null,
                suspended_at: null,
                restriction_reason: currentUser.activities_frozen === true ? (currentUser.freeze_reason || null) : null
            };
        } else if (cleanAction === 'freeze') {
            updates = {
                activities_frozen: true,
                frozen_at: now,
                restriction_reason: cleanReason,
                freeze_reason: cleanReason
            };
        } else if (cleanAction === 'unfreeze') {
            updates = {
                activities_frozen: false,
                frozen_at: null,
                freeze_reason: null,
                restriction_reason: currentUser.account_status === 'suspended'
                    ? (currentUser.suspension_reason || null)
                    : null
            };
        }

        await userRef.update(updates);

        await admin.database().ref(`moderation_logs/${targetUid}`).push({
            action: cleanAction,
            reason: needsReason ? cleanReason : 'Lifted',
            by: ctx.uid,
            at: now,
            suspendedUntil: updates.suspended_until || null
        });

        return res.status(200).json({ success: true, action: cleanAction, targetUid });
    } catch (err) {
        console.error('moderation error:', err.message);
        return res.status(500).json({ success: false, error: SUPPORT_ERROR_MESSAGE });
    }
});

// Maps to: POST /api/admin/check-user-activity
router.post('/check-user-activity', async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ allowed: false, error: "Missing authorization token." });
        }

        const decoded = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1]);
        const targetUid = req.body?.uid || decoded.uid;
        const requiredAmount = req.body?.amount ?? req.body?.requiredAmount ?? 0;

        const result = await evaluateUserActivityGuard(targetUid, requiredAmount);
        if (!result.allowed) {
            return res.status(result.status).json({
                allowed: false,
                code: result.code,
                forceLogout: Boolean(result.forceLogout),
                error: result.error
            });
        }

        return res.status(200).json({ allowed: true, balance: result.balance });
    } catch (err) {
        console.error("check-user-activity error:", err.message);
        return res.status(500).json({ allowed: false, error: SUPPORT_ERROR_MESSAGE });
    }
});

// Maps to: GET /api/admin/verify-status
router.get('/verify-status', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ isAdmin: false, error: ctx.error });
        }

        if (ctx.isAdmin) {
            return res.status(200).json({
                isAdmin: true,
                isMaster: ctx.isMaster,
                roles: ctx.roles,
                buttons: ctx.buttons
            });
        } else {
            return res.status(403).json({
                isAdmin: false,
                message: "Standard account context."
            });
        }
    } catch (error) {
        console.error("Verification engine route error:", error);
        return res.status(500).json({ isAdmin: false, error: "Internal validation pipeline failure." });
    }
});

// Maps to: GET /api/admin/user  (Vtunaija)
router.get('/user', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ error: ctx.error });
        }

        if (!ctx.isMaster) {
            return res.status(403).json({ error: "Access Denied" });
        }

        const vtuKey = process.env.VTUNAIJA_API_KEY?.trim();
        if (!vtuKey) throw new Error("VTU key missing from Render variables layout");

        const vtuRes = await axios.get('https://vtunaija.com.ng/api/user/', {
            headers: { 'Authorization': `Token ${vtuKey}` },
            timeout: 10000
        });

        return res.status(200).json(vtuRes.data);

    } catch (err) {
        console.error("Intercepted System Error:", err.message);
        return res.status(200).json({ balance: "0.00", error: err.message });
    }
});

// ====================== MASTER PROVIDER BALANCES ======================

// GET /api/admin/balance/pairgate
router.get('/balance/pairgate', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ error: ctx.error });
        }

        if (!ctx.isMaster) {
            return res.status(403).json({ error: "Access Denied" });
        }

        const response = await axios.get('https://pairgate.com/api/v1/wallet/balance', {
            headers: {
                'Authorization': `Bearer ${process.env.PAIRGATE_API_KEY}`,
                'Cache-Control': 'no-cache',
                'Accept': 'application/json'
            },
            timeout: 10000
        });

        const data = response.data;
        return res.json({
            success: true,
            balance: data?.data?.balance ?? 0,
            unit: data?.data?.currency || 'NGN'
        });

    } catch (err) {
        console.error("Pairgate balance error:", err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// GET /api/admin/balance/bulksmslive
router.get('/balance/bulksmslive', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ error: ctx.error });
        }

        if (!ctx.isMaster) {
            return res.status(403).json({ error: "Access Denied" });
        }

        const response = await axios.post('https://api.bulksmslive.com/v2/app/balance', {}, {
            headers: {
                'Authorization': `Bearer ${process.env.BULKSMSLIVE_API_KEY}`,
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            },
            timeout: 15000
        });

        const data = response.data;
        console.log("BulkSMSLive raw response:", JSON.stringify(data));

        const balance = data.amount
                    ?? data.balance
                    ?? data.Balance
                    ?? data.units
                    ?? 0;

        return res.json({
            success: true,
            balance: Number(balance) || 0,
            unit: 'SMS Units'
        });

    } catch (err) {
        console.error("BulkSMSLive balance error:", err.response?.data || err.message);
        return res.status(500).json({
            success: false,
            error: err.response?.data || err.message
        });
    }
});

// GET /api/admin/balance/wisepay
router.get('/balance/wisepay', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ error: ctx.error });
        }

        if (!ctx.isMaster) {
            return res.status(403).json({ error: "Access Denied" });
        }

        const response = await axios.post('https://wisepay.com.ng/api/live/v1/load/wallet-balance', {
            email: process.env.WISEPAY_EMAIL || ''
        }, {
            headers: {
                'Authorization': `Bearer ${process.env.WISEPAY_API_KEY}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            timeout: 15000
        });

        const data = response.data;
        console.log("WisePay raw response:", JSON.stringify(data));

        const balance = data?.data?.product?.wallet
                     ?? data?.data?.wallet
                     ?? data?.wallet
                     ?? data?.balance
                     ?? 0;

        return res.json({
            success: true,
            balance: parseFloat(balance) || 0,
            unit: 'NGN'
        });

    } catch (err) {
        console.error("WisePay balance error:", err.response?.data || err.message);
        return res.status(500).json({
            success: false,
            error: err.response?.data || err.message
        });
    }
});

// GET /api/admin/balance/clubkonnect
router.get('/balance/clubkonnect', async (req, res) => {
    try {
        const ctx = await resolveAdminContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status).json({ error: ctx.error });
        }

        if (!ctx.isMaster) {
            return res.status(403).json({ error: "Access Denied" });
        }

        const creds = resolveClubkonnectCredentials();
        if (!creds) {
            return res.status(500).json({
                success: false,
                error: "CLUBKONNECT_USER_ID or CLUBKONNECT_API_KEY not configured"
            });
        }

        const response = await axios.get('https://www.nellobytesystems.com/APIWalletBalanceV1.asp', {
            params: {
                UserID: creds.userId,
                APIKey: creds.apiKey
            },
            timeout: 15000
        });

        const data = response.data || {};
        console.log("Clubkonnect raw response:", JSON.stringify({
            ...data,
            APIKey: data.APIKey ? '[REDACTED]' : undefined
        }));

        const rawBalance = data.balance
                       ?? data.wallet_balance
                       ?? data.walletbalance
                       ?? data.Balance
                       ?? 0;

        const balance = parseFloat(String(rawBalance).replace(/,/g, ''));
        if (Number.isNaN(balance)) {
            return res.status(502).json({
                success: false,
                error: "Unexpected Clubkonnect balance response"
            });
        }

        return res.json({
            success: true,
            balance,
            unit: 'NGN'
        });

    } catch (err) {
        console.error("Clubkonnect balance error:", err.response?.data || err.message);
        return res.status(500).json({
            success: false,
            error: err.response?.data || err.message
        });
    }
});

router.evaluateUserActivityGuard = evaluateUserActivityGuard;
router.checkUserActivityGuard = checkUserActivityGuard;

module.exports = router;

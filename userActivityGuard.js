const admin = require('firebase-admin');

const SUPPORT_ERROR_MESSAGE = "Something went wrong, please contact customer support.";

function formatSuspensionDuration(suspendedUntil, now = Date.now(), fallbackLabel = '') {
    const remainingMs = Math.max(0, Number(suspendedUntil || 0) - now);
    if (remainingMs <= 0) return fallbackLabel || 'the specified period';

    const totalMinutes = Math.ceil(remainingMs / 60000);
    if (totalMinutes < 60) {
        return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
    }

    const totalHours = Math.ceil(remainingMs / 3600000);
    if (totalHours < 48) {
        return `${totalHours} hour${totalHours === 1 ? '' : 's'}`;
    }

    const days = Math.floor(remainingMs / 86400000);
    const remHours = Math.floor((remainingMs % 86400000) / 3600000);
    if (days > 0 && remHours > 0) {
        return `${days} day${days === 1 ? '' : 's'} and ${remHours} hour${remHours === 1 ? '' : 's'}`;
    }
    return `${Math.max(1, days)} day${days === 1 ? '' : 's'}`;
}

function getRestrictionState(user = {}, now = Date.now()) {
    const statusLower = String(user.account_status || '').trim().toLowerCase();
    const suspendedUntil = Number(user.suspended_until || 0);

    const isBlocked = statusLower === 'blocked';
    const isSuspended = statusLower === 'suspended' || suspendedUntil > now;
    const isFrozen = user.activities_frozen === true || statusLower === 'frozen';

    const reason = (
        user.restriction_reason ||
        user.block_reason ||
        user.suspension_reason ||
        user.freeze_reason ||
        ''
    ).toString().trim();

    if (isBlocked) {
        return {
            restricted: true,
            type: 'blocked',
            forceLogout: true,
            code: 'ACCOUNT_BLOCKED',
            reason,
            error: reason
                ? `Your account has been blocked (${reason}). Please contact customer support.`
                : `Your account has been blocked. ${SUPPORT_ERROR_MESSAGE}`
        };
    }

    if (isSuspended) {
        const periodText = formatSuspensionDuration(suspendedUntil, now, user.suspension_duration_label);
        const untilText = suspendedUntil > now ? ` (until ${new Date(suspendedUntil).toLocaleString('en-NG')})` : '';
        return {
            restricted: true,
            type: 'suspended',
            forceLogout: false,
            code: 'ACCOUNT_SUSPENDED',
            suspendedUntil,
            reason,
            error: reason
                ? `Your account was suspended for the period of ${periodText}${untilText}. Reason: ${reason}.`
                : `Your account was suspended for the period of ${periodText}${untilText}.`
        };
    }

    if (isFrozen) {
        return {
            restricted: true,
            type: 'frozen',
            forceLogout: false,
            code: 'ACTIVITY_RESTRICTED',
            reason,
            error: SUPPORT_ERROR_MESSAGE
        };
    }

    return { restricted: false, type: 'active', forceLogout: false, reason: '', error: null };
}

function isRestrictedUser(user = {}, now = Date.now()) {
    return getRestrictionState(user, now).restricted;
}

async function evaluateUserActivityGuard(uid, requiredAmount = 0) {
    if (!uid || String(uid).includes('.')) {
        return { allowed: false, status: 401, code: 'INVALID_SESSION', error: 'Invalid Session' };
    }

    const snap = await admin.database().ref(`users/${uid}`).once('value');
    const user = snap.val();

    if (!user) {
        return { allowed: false, status: 404, code: 'USER_NOT_FOUND', error: 'User record not found.' };
    }

    const balance = parseFloat(user.balance) || 0;
    const needed = Math.max(0, parseFloat(requiredAmount) || 0);

    if (needed > 0 && balance < needed) {
        return {
            allowed: false,
            status: 400,
            code: 'INSUFFICIENT_BALANCE',
            error: 'Insufficient balance.'
        };
    }

    const state = getRestrictionState(user);
    if (state.restricted) {
        return {
            allowed: false,
            status: 403,
            code: state.code,
            forceLogout: state.forceLogout,
            reason: state.reason,
            suspendedUntil: state.suspendedUntil || null,
            error: state.error
        };
    }

    return { allowed: true, balance, user };
}

function extractAmount(req) {
    const body = req.body || {};
    return body.amount
        ?? body.requiredAmount
        ?? body.plan_amount
        ?? body.totalAmount
        ?? body.total
        ?? body.price
        ?? 0;
}

function checkUserActivityGuard(amountSelector = extractAmount) {
    return async (req, res, next) => {
        try {
            const body = req.body || {};
            let uid = req.user?.uid || body.uid || body.userId || body.senderUid || req.params?.uid;

            const authHeader = req.headers.authorization;
            if (!uid && authHeader && authHeader.startsWith('Bearer ')) {
                const decoded = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1]);
                req.user = decoded;
                uid = decoded.uid;
            }

            if (!uid) {
                return res.status(401).json({ success: false, error: 'Unauthorized user context.' });
            }

            const requiredAmount = typeof amountSelector === 'function' ? amountSelector(req) : amountSelector;
            const check = await evaluateUserActivityGuard(uid, requiredAmount);

            console.log('[GUARD]', req.method, req.originalUrl, 'uid=', uid, 'allowed=', check.allowed, 'code=', check.code || 'OK');

            if (!check.allowed) {
                return res.status(check.status).json({
                    success: false,
                    code: check.code,
                    forceLogout: Boolean(check.forceLogout),
                    error: check.error
                });
            }

            req.userGuard = check;
            return next();
        } catch (err) {
            console.error('User activity guard error:', err.message);
            return res.status(500).json({ success: false, error: SUPPORT_ERROR_MESSAGE });
        }
    };
}

module.exports = {
    SUPPORT_ERROR_MESSAGE,
    formatSuspensionDuration,
    getRestrictionState,
    isRestrictedUser,
    evaluateUserActivityGuard,
    checkUserActivityGuard,
    extractAmount
};

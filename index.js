const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const path = require('path');
const {
    SUPPORT_ERROR_MESSAGE,
    evaluateUserActivityGuard,
    extractAmount
} = require('./userActivityGuard');
const {
    startReconcilerLoop,
    recoverClubkonnectOrderById
} = require('./services/transactionReconciler');

const DEPLOY_BUILD = 'reconcile-ck-v2';
const serviceAccountPath = path.join(__dirname, 'firebase-credentials.json');

try {
    if (!admin.apps.length) {
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccountPath),
            databaseURL: "https://dnezerlinks-default-rtdb.firebaseio.com"
        });
        console.log("✅ Firebase Admin Initialized perfectly via Secret File!");
    }
} catch (error) {
    console.error("❌ Firebase Admin initialization failed:", error.message);
}

const app = express();

app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-billstack-signature', 'x-cron-secret', 'Idempotency-Key']
}));

app.use((req, res, next) => {
    res.setHeader('X-Dnezerlinks-Build', DEPLOY_BUILD);
    next();
});

app.use(express.json({ type: ['application/json', 'text/plain', 'application/vnd.api+json'] }));
app.use(express.urlencoded({ extended: true }));

const extractUser = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
            const token = authHeader.split('Bearer ')[1];
            const decodedToken = await admin.auth().verifyIdToken(token);
            req.user = decodedToken;
        } catch (e) {
            // Let downstream guards handle invalid/missing tokens
        }
    }
    next();
};

app.use(extractUser);

app.use('/api/webhook', require('./routes/webhookRoutes'));
app.use('/api/billstack/webhook', require('./routes/webhookRoutes'));
app.use('/api/account', require('./routes/accountRoutes'));
app.use('/webhook', require('./routes/fbchat/controlroom'));
app.use('/whatsapp-webhook', require('./routes/wachat/controlroom'));

app.get('/api/reconcile-clubkonnect', (req, res) => {
    res.json({ ok: true, build: DEPLOY_BUILD, route: '/api/reconcile-clubkonnect' });
});

app.post('/api/reconcile-clubkonnect', async (req, res) => {
    console.log('[RECONCILE_HIT]', req.originalUrl, 'orderId=', req.body?.orderId || req.body?.requestId);
    try {
        let decodedUser = req.user;
        if (!decodedUser) {
            const authHeader = req.headers.authorization || '';
            const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
            if (!token) return res.status(401).json({ success: false, error: 'Missing auth token' });
            decodedUser = await admin.auth().verifyIdToken(token);
        }

        const {
            orderId,
            requestId,
            service,
            network,
            amount,
            pinAmount,
            description,
            targetDetails,
            brandName,
            txKey
        } = req.body || {};

        const record = await recoverClubkonnectOrderById({
            uid: decodedUser.uid,
            orderId,
            requestId,
            service,
            network,
            amount,
            pinAmount,
            description,
            targetDetails,
            brandName,
            txKey
        });

        return res.json({ ok: true, success: true, build: DEPLOY_BUILD, transaction: record });
    } catch (err) {
        console.error('Reconcile ClubKonnect error:', err.message);
        return res.status(500).json({ success: false, error: err.message || 'Reconciliation failed' });
    }
});

const securityGatekeeper = async (req, res, next) => {
    if (
        req.method === 'GET' ||
        req.method === 'OPTIONS' ||
        req.method === 'HEAD' ||
        req.path === '/' ||
        req.path.includes('/validate') ||
        req.path.includes('/webhook') ||
        req.path.includes('/reconcile') ||
        req.path.includes('/callback/') ||
        req.path.includes('/search-user') ||
        req.path.includes('/validate-meter') ||
        req.path.includes('/verify') ||
        req.path.includes('/users') ||
        req.path.includes('/fund') ||
        req.path.startsWith('/admin')
    ) {
        return next();
    }

    const body = req.body || {};
    const activeUid = req.user?.uid || body.uid || body.userId || body.senderUid;

    if (!activeUid || String(activeUid).includes('.')) {
        return res.status(400).json({ success: false, error: 'Invalid Session' });
    }

    try {
        const amount = extractAmount(req);
        const guardResult = await evaluateUserActivityGuard(activeUid, amount);
        console.log('[GATEKEEPER]', req.method, req.originalUrl, 'uid=', activeUid, 'allowed=', guardResult.allowed, 'code=', guardResult.code || 'OK');

        if (!guardResult.allowed) {
            return res.status(guardResult.status).json({
                success: false,
                code: guardResult.code,
                forceLogout: Boolean(guardResult.forceLogout),
                error: guardResult.error
            });
        }

        if (req.path.startsWith('/sendmoney')) {
            return next();
        }

        const pinSnapshot = await admin.database().ref(`users/${activeUid}/transaction_pin`).once('value');
        const altPinSnapshot = await admin.database().ref(`users/${activeUid}/pin`).once('value');
        const storedPin = pinSnapshot.val() || altPinSnapshot.val();
        if (!storedPin || String(storedPin).trim() !== String(body.pin || '').trim()) {
            return res.status(400).json({ success: false, error: 'Invalid PIN' });
        }

        return next();
    } catch (e) {
        console.error('Gatekeeper error:', e.message);
        return res.status(500).json({ success: false, error: SUPPORT_ERROR_MESSAGE });
    }
};

app.use('/api', securityGatekeeper);
app.use('/api', require('./routes/api'));

app.get('/', (req, res) => res.send("Dnezerlinks API Online"));

app.use((err, req, res, next) => {
    console.error("🔥 Global Error:", err.stack);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
});

startReconcilerLoop({ intervalMs: 180000 });

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server started on port ${PORT} (${DEPLOY_BUILD})`));

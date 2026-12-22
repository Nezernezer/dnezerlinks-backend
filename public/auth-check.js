const BACKEND_URL = "https://api.dlinks.name.ng";
const isLoginPage = window.location.pathname.endsWith('/login.html');

const activeUser = localStorage.getItem('currentUser');
if (!activeUser && !isLoginPage) {
    alert("Please login to access Dnezerlinks services.");
    window.location.href = "/login.html";
}

async function enforceSessionGuard(user) {
    try {
        let token = "";
        if (user && typeof user.getIdToken === "function") {
            token = await user.getIdToken();
        } else if (typeof firebase !== "undefined" && firebase.auth && firebase.auth().currentUser) {
            token = await firebase.auth().currentUser.getIdToken();
        }
        if (!token) return;

        const res = await fetch(`${BACKEND_URL}/api/admin/check-session`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`
            }
        });
        const data = await res.json().catch(() => ({}));

        if (data.code === "ACCOUNT_BLOCKED" || data.forceLogout === true) {
            try {
                localStorage.removeItem('currentUser');
                localStorage.removeItem('userEmail');
                localStorage.removeItem('dnezer_saved_email');
                localStorage.removeItem('dnezer_saved_pass');
                sessionStorage.clear();
            } catch (_) {}

            if (typeof firebase !== "undefined" && firebase.auth) {
                await firebase.auth().signOut().catch(() => {});
            }

            const msg = encodeURIComponent(
                data.error || "Your account has been blocked. Please contact customer support."
            );
            if (!isLoginPage) {
                window.location.replace(`/login.html?blocked=1&msg=${msg}`);
            }
        }
    } catch (err) {
        console.error("Session guard check failed:", err);
    }
}

window.dlinksEnforceSessionGuard = enforceSessionGuard;

if (typeof firebase !== "undefined" && firebase.auth) {
    firebase.auth().onAuthStateChanged((user) => {
        if (user) enforceSessionGuard(user);
    });
}

window.addEventListener('load', function() {
    const footer = document.createElement('div');
    footer.className = 'footer-info';
    footer.innerHTML = 'Dnezerlinks Business Manager v2.0';
    document.body.appendChild(footer);
});

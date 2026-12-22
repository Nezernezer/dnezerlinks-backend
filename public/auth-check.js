const BACKEND_URL = "https://api.dlinks.name.ng";

// 1. Local session presence check
const activeUser = localStorage.getItem('currentUser');
if (!activeUser) {
    alert("Please login to access Dnezerlinks services.");
    window.location.href = "/login.html";
}

// 2. Backend block/restriction enforcement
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
                localStorage.clear();
                sessionStorage.clear();
            } catch (_) {}

            if (typeof firebase !== "undefined" && firebase.auth) {
                await firebase.auth().signOut().catch(() => {});
            }

            const msg = encodeURIComponent(
                data.error || "Your account has been blocked. Please contact customer support."
            );

            if (!window.location.pathname.endsWith("/login.html")) {
                window.location.replace(`/login.html?blocked=1&msg=${msg}`);
            } else {
                window.dispatchEvent(new CustomEvent("dlinks:account-blocked", { detail: data }));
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

// 3. Global Footer Injection
window.addEventListener('load', function() {
    const footer = document.createElement('div');
    footer.className = 'footer-info';
    footer.innerHTML = 'Dnezerlinks Business Manager v2.0';
    document.body.appendChild(footer);
});

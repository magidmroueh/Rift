const heading = document.querySelector("h1");
const status = document.querySelector('[role="status"]');
const token = new URLSearchParams(location.hash.slice(1)).get("bootstrap");
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

try {
  if (token) {
    const response = await fetch("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!response.ok) throw new Error("This sign-in link has expired. Run rift open again.");
  }
  const response = await fetch("/api/v1/session");
  if (response.ok) {
    heading.textContent = "Local daemon connected";
    status.textContent = "This browser is signed in to Rift.";
  } else {
    status.textContent = "Run rift open to connect this browser.";
  }
} catch (error) {
  status.textContent = error.message;
}

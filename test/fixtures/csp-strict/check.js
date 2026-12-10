// Shows whether this page's policy is in force: eval must be refused.
document.addEventListener("DOMContentLoaded", () => {
  const status = document.getElementById("eval-status");
  try {
    (0, eval)("1");
    status.textContent = "allowed (the policy is NOT in force: serve the folder over http)";
  } catch (e) {
    status.textContent = `refused (${e.name})`;
  }
});

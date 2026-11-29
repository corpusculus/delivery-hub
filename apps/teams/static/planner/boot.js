// Jira gives an app one page, and its admin pages are for Jira admins only, so team managers open settings here (#settings).
// The header stays: switching swaps only what is below it (body.in-settings in the CSS), with no page reload. The SAP export (#sap) works the same way.
// Each side loads the first time it is opened and refreshes itself on later visits (its own hashchange listener).
function route() {
  const settings = location.hash === '#settings', sap = location.hash === '#sap';
  document.body.classList.toggle('in-settings', settings);
  document.body.classList.toggle('in-sap', sap);
  scrollTo(0, 0);
  settings ? import('../settings/main.js') : sap ? import('../sap/main.js') : import('./main.js');
}
addEventListener('hashchange', route);
route();

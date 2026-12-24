// Both Vite and Express embed the selected public config before the app runs.
// Every component, including lazy routes, uses this same snapshot.
export const TENANT = window.__TENANT_CONFIG__;
export const { logo, logoFallback } = TENANT.branding;
export const IS_NORTHERNLION = TENANT.id === 'northernlion';

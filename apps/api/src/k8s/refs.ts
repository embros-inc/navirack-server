/** Shape of the references the Kubernetes engine hands out: checked without loading the engine itself. */
const NS = 'navirack-[a-z0-9]([a-z0-9-]{0,57}[a-z0-9])?';
const SLUG = '[a-z0-9]([a-z0-9-]{0,98}[a-z0-9])?';
export const K8S_PROJECT_RE = new RegExp(`^${NS}$`);
export const K8S_RESOURCE_RE = new RegExp(`^(${NS})/(${SLUG})$`);
export const K8S_DEPLOYMENT_RE = new RegExp(`^(${NS})/(${SLUG})@([br][0-9]{10}-[0-9a-f]{6})$`);
export const K8S_DATABASE_RE = new RegExp(`^(${NS})/(navirackdb-(redis|pg)-[a-z0-9-]{1,46})$`);

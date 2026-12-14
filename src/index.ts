// Package root. Default export: the OpenCode plugin (also reachable as ./server).
// `createAntigravity` is the provider factory, for loading the provider alone via
// `"npm": "file://…/dist/index.js"` (OpenCode picks the first `create*` export).
export { createAntigravity, type AntigravitySettings } from "./provider.js";
export { default } from "./plugin.js";

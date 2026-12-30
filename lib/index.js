/**
 * dsh-conversation-notify — server (node) half.
 *
 * 纯 UI（浏览器）插件：node 端只需要满足 Cordis 插件契约即可，真正的逻辑在
 * client 半（通过 package.json 的 exports["./client"] + dsh.client 被 web 前端注入）。
 */
export const name = "dsh-conversation-notify";
export const inject = [];
export function apply() {}

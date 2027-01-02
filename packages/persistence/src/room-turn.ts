// A flattened tool request or a replay of the native task envelope is never
// a receipt. Do not execute it, or publish it as an ordinary chat message.
export function containsRoomProtocol(text: string): boolean {
  return /【本次执行】(?:类型|request_id)|【最近群消息】以下是本群|<\s*(?:invoke\s+name\s*=\s*["'“”]?delegate\b|parameter\s+name\s*=\s*["'“”]?(?:bot_id|public_reply|artifact_ids)\b)|<\/?(?:function_calls|tool_calls?)>/iu.test(text);
}

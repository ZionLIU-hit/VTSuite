export type PacketParameter = Record<string, any>;

/**
 * Use Native's packet_role fields as the format's canonical header schema.
 * Template business/example parameters are never copied into an existing
 * command; its original payload fields remain byte-for-byte JSON objects.
 */
export function mergeNativePacketHeaders(existingFields: PacketParameter[], templateFields: PacketParameter[]): PacketParameter[] {
  const headers = templateFields.filter(field => typeof field.packet_role === 'string' && field.packet_role.length > 0);
  if (!headers.length || !headers.some(field => field.packet_role === 'destination_address')) {
    throw new Error('Native Core 未返回完整 zlq 默认包头字段；协议定义未修改。');
  }
  const roleCounts = new Map<string, number>();
  for (const field of headers) roleCounts.set(field.packet_role, (roleCounts.get(field.packet_role) ?? 0) + 1);
  if ([...roleCounts.values()].some(count => count > 1)) throw new Error('Native Core 返回了重复 packet_role；协议定义未修改。');

  const existingByRole = new Map(existingFields.filter(field => field.packet_role).map(field => [String(field.packet_role), field]));
  const schemaRoles = new Set(headers.map(field => String(field.packet_role)));
  const canonicalHeaders = headers.map(field => existingByRole.get(String(field.packet_role)) ?? field);
  const additionalHeaders = existingFields.filter(field => field.packet_role && !schemaRoles.has(String(field.packet_role)));
  const originalPayload = existingFields.filter(field => !field.packet_role);
  return [...canonicalHeaders, ...additionalHeaders, ...originalPayload];
}

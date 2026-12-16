import type { RemoteRole, SerialPort } from '../types';

export interface PortCapabilities {
  isRemote: boolean;
  canWrite: boolean;
  canControl: boolean;
  canLoan: boolean;
  canLocalTool: boolean;
  canLocalFileSend: boolean;
  isLoaned: boolean;
}

export function isRemotePortId(portId: string | null | undefined): boolean {
  return typeof portId === 'string' && portId.startsWith('remote::');
}

export function isRemotePort(port: Pick<SerialPort, 'id' | 'type'> | null | undefined): boolean {
  return !!port && (port.type === 'remote' || isRemotePortId(port.id));
}

export function parseRemotePortId(portId: string | null | undefined): { hostId: string; remotePortId: string } | null {
  if (!isRemotePortId(portId)) return null;
  const rest = (portId as string).slice('remote::'.length);
  const sepIdx = rest.indexOf('::');
  if (sepIdx <= 0) return null;
  const hostId = rest.slice(0, sepIdx).trim();
  const remotePortId = rest.slice(sepIdx + 2).trim();
  if (!hostId || !remotePortId) return null;
  return { hostId, remotePortId };
}

export function formatSerialTabTitle(
  port: Pick<SerialPort, 'id' | 'name' | 'alias' | 'type' | 'hostId' | 'hostLabel' | 'remotePortId'> | undefined,
  fallbackPortId: string,
): string {
  if (!port) {
    const parsed = parseRemotePortId(fallbackPortId);
    return parsed ? `${parsed.remotePortId} / ${parsed.hostId}` : fallbackPortId;
  }
  if (port.type === 'remote' || isRemotePortId(port.id)) {
    const host = (port.hostLabel || port.hostId || '').trim();
    const target = (port.remotePortId || port.name || port.id).trim();
    // Keep the actual port identity at the start. A host label is user
    // supplied metadata and must not push COMxx out of a compact tab.
    const base = host ? `${target} / ${host}` : target;
    return port.alias ? `${base} ${port.alias}`.trim() : base;
  }
  return `${port.id} ${port.alias || ''}`.trim();
}

/**
 * Formats a port label for width-constrained controls. Keep the stable port
 * identity first so a long user/device name can never hide COMxx.
 */
export function formatPortDisplayLabel(
  port: Pick<SerialPort, 'id' | 'name' | 'alias' | 'hostId' | 'hostLabel' | 'remotePortId'> & { type?: SerialPort['type'] } | undefined,
  fallbackPortId: string,
): string {
  const isRemote = !!port && (port.type === 'remote' || isRemotePortId(port.id));
  const portId = port
    ? isRemote
      ? (port.remotePortId || port.name || port.id).trim()
      : port.id
    : (parseRemotePortId(fallbackPortId)?.remotePortId ?? fallbackPortId);
  const metadata = isRemote
    ? [port?.hostLabel?.trim() || port?.hostId?.trim(), port?.alias?.trim()]
    : [port?.alias?.trim() || port?.name?.trim()];
  const suffix = metadata.filter((value): value is string => !!value && value !== portId).join(' · ');
  return suffix ? `${portId} (${suffix})` : portId;
}

export function normalizeRemoteRole(role: string | undefined): RemoteRole | undefined {
  if (role === 'observe' || role === 'write' || role === 'control') return role;
  return undefined;
}

export function getPortCapabilities(port: SerialPort | null | undefined): PortCapabilities {
  if (!port) {
    return {
      isRemote: false,
      canWrite: false,
      canControl: false,
      canLoan: false,
      canLocalTool: false,
      canLocalFileSend: false,
      isLoaned: false,
    };
  }
  const isLoaned = !!(port.loan || port.pluginToolRunning || port.toolRunning);
  if (!isRemotePort(port)) {
    return {
      isRemote: false,
      canWrite: true,
      canControl: true,
      canLoan: true,
      canLocalTool: true,
      canLocalFileSend: true,
      isLoaned,
    };
  }
  const role: RemoteRole = port.remoteRole ?? 'observe';
  const canWrite = role === 'write' || role === 'control';
  const canControl = role === 'control';
  const canLoan = !!port.remoteAllowLoan && role === 'control';
  return {
    isRemote: true,
    canWrite,
    canControl,
    canLoan,
    canLocalTool: false,
    canLocalFileSend: false,
    isLoaned,
  };
}

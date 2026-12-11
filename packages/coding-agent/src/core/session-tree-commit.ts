import type { ReadonlySessionManager } from "./session-manager.ts";

const listeners = new WeakMap<ReadonlySessionManager, Set<() => void>>();

/** Register internal cleanup that must run synchronously on a committed tree change. */
export function onSessionTreeCommit(session: ReadonlySessionManager, listener: () => void): () => void {
	let callbacks = listeners.get(session);
	if (!callbacks) {
		callbacks = new Set();
		listeners.set(session, callbacks);
	}
	callbacks.add(listener);
	return () => {
		callbacks.delete(listener);
	};
}

export function notifySessionTreeCommit(session: ReadonlySessionManager): void {
	const callbacks = listeners.get(session);
	if (callbacks) for (const callback of callbacks) callback();
}

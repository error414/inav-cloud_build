import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import type { Snapshot } from './types';

// Live data from socket.io: an overview of workers and jobs, and a job log on request.
// Read-only; changes go through REST and forms with a Save button.

interface Live {
	snapshot: Snapshot | null;
	connected: boolean;
	socket: Socket | null;
}

const LiveContext = createContext<Live>({ snapshot: null, connected: false, socket: null });

export function LiveProvider({ children }: { children: ReactNode }) {
	const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
	const [connected, setConnected] = useState(false);
	const [socket, setSocket] = useState<Socket | null>(null);

	useEffect(() => {
		const connection = io({ path: '/socket.io' });
		setSocket(connection);
		connection.on('connect', () => setConnected(true));
		connection.on('disconnect', () => setConnected(false));
		connection.on('snapshot', (data: Snapshot) => setSnapshot(data));
		return () => {
			connection.close();
		};
	}, []);

	const value = useMemo(() => ({ snapshot, connected, socket }), [snapshot, connected, socket]);
	return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive(): Live {
	return useContext(LiveContext);
}

/** Current time, refreshed every second (for values like "5 s ago"). */
export function useNow(intervalMs = 1000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

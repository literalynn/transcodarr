/** Abonnement WebSocket /ws/queue : jobs actifs + progression temps réel.
 *  Une seule connexion pour toute l'appli (QueueSocketProvider) ; seuls les
 *  composants qui appellent useQueueSocket() se redessinent à chaque
 *  événement. */

import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ActiveJob } from "@/api/client";

export interface QueueEvent {
  type: string;
  [key: string]: unknown;
}

interface QueueSocketState {
  active: ActiveJob[];
  connected: boolean;
}

// Un job fini rend ces données périmées. Des morceaux courts finissent à
// plusieurs par seconde : un rechargement par délai, pas un par événement
// (913 requêtes de stats en une minute saturaient la base)
const REFRESH_DELAY_MS = {
  job: 1000,
  file: 1000,
  queue: 5000,
  jobs: 5000,
  files: 15000,
  stats: 30000,
};

const QueueSocketContext = createContext<QueueSocketState | null>(null);

export function QueueSocketProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<ActiveJob[]>([]);
  const [connected, setConnected] = useState(false);
  const qc = useQueryClient();
  const activeRef = useRef<Map<number, ActiveJob>>(new Map());

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let lost = false;
    let retry: number | undefined;
    // Onglet caché : rien n'est rechargé, sauf une fois au retour
    let missed = false;
    const pending = new Map<string, number>();

    // Sans relancer une requête encore en cours : le serveur, lui, finirait les deux
    const invalidate = (key: string) =>
      void qc.invalidateQueries({ queryKey: [key] }, { cancelRefetch: false });

    const refresh = () => {
      for (const [key, delay] of Object.entries(REFRESH_DELAY_MS)) {
        if (pending.has(key)) continue;
        const timer = window.setTimeout(() => {
          pending.delete(key);
          if (document.hidden) missed = true;
          else invalidate(key);
        }, delay);
        pending.set(key, timer);
      }
    };

    const refreshNow = () => {
      for (const key of [...Object.keys(REFRESH_DELAY_MS), "scans", "health"]) invalidate(key);
    };

    const onVisible = () => {
      if (document.hidden || !missed) return;
      missed = false;
      refreshNow();
    };
    document.addEventListener("visibilitychange", onVisible);

    const connect = () => {
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${window.location.host}/ws/queue`);
      ws.onopen = () => {
        setConnected(true);
        if (!lost) return;
        // Événements perdus pendant la coupure
        lost = false;
        if (document.hidden) missed = true;
        else refreshNow();
      };
      ws.onclose = () => {
        lost = true;
        setConnected(false);
        if (!closed) retry = window.setTimeout(connect, 3000);
      };
      ws.onmessage = (msg: MessageEvent<string>) => {
        const event = JSON.parse(msg.data) as QueueEvent;
        const map = activeRef.current;
        switch (event.type) {
          case "snapshot": {
            map.clear();
            for (const job of (event.active as ActiveJob[] | undefined) ?? []) {
              map.set(job.job_id, job);
            }
            break;
          }
          case "job_started": {
            const job = event.job as ActiveJob;
            map.set(job.job_id, job);
            break;
          }
          case "progress": {
            const id = event.job_id as number;
            const existing = map.get(id);
            if (existing) {
              map.set(id, {
                ...existing,
                percent: (event.percent as number | null) ?? existing.percent,
                fps: (event.fps as number | null) ?? existing.fps,
                speed: (event.speed as number | null) ?? existing.speed,
                eta_s: (event.eta_s as number | null) ?? existing.eta_s,
              });
            }
            break;
          }
          case "phase": {
            const id = event.job_id as number;
            const existing = map.get(id);
            if (existing) {
              map.set(id, { ...existing, phase: (event.phase as string) ?? null });
            }
            break;
          }
          case "job_finished":
          case "job_cancelled": {
            map.delete(event.job_id as number);
            refresh();
            break;
          }
          case "job_success":
          case "job_failed":
          case "job_no_gain":
            refresh();
            return;
          case "scan_started":
          case "scan_finished":
            if (document.hidden) missed = true;
            else invalidate("scans");
            if (event.type === "scan_finished") refresh();
            return;
          default:
            return;
        }
        setActive([...map.values()]);
      };
    };
    connect();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onVisible);
      if (retry !== undefined) window.clearTimeout(retry);
      for (const timer of pending.values()) window.clearTimeout(timer);
      ws?.close();
    };
  }, [qc]);

  const value = useMemo(() => ({ active, connected }), [active, connected]);
  return <QueueSocketContext.Provider value={value}>{children}</QueueSocketContext.Provider>;
}

export function useQueueSocket(): QueueSocketState {
  const state = useContext(QueueSocketContext);
  if (!state) throw new Error("useQueueSocket hors du QueueSocketProvider");
  return state;
}

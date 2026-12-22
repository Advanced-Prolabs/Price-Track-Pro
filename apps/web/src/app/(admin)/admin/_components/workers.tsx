import { Badge } from "@/components/ui";
import { ago, dateTime } from "@/lib/format";
import { count } from "../_lib/text";
import type { Worker } from "../_lib/types";
import { Table } from "./parts";
export const WorkerTable = ({ items }: { items: Worker[] }) => <Table label="Trackers" head={["Tracker", "State", "Working on", "Finished", "Memory", "Started", "Version"]} empty="No tracker has reported yet. Prices are not being checked." min={760}>{items.map((w) => <tr key={w.worker_id}><td className="[overflow-wrap:anywhere]">{w.worker_id}</td><td><Badge tone={w.online ? "ok" : "bad"}>{w.online ? "Running" : "Not responding"}</Badge><span className="block text-sm text-muted">Seen {ago(w.last_seen_at)}</span></td><td className="num">{w.stats.running ?? 0} of {w.stats.slots ?? 0}</td><td className="num">{count(w.stats.done)}</td><td className="num">{w.stats.rss_mb ? `${w.stats.rss_mb} MB` : "Not reported"}</td><td>{dateTime(w.started_at)}</td><td>{w.version ?? "Not reported"}</td></tr>)}</Table>;

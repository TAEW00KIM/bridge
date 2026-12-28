export type OpenResult = { ok: true } | { ok: false; reason: "missing" | "outside_home" | "runs" | "no_app" | "failed" };
export type Open = (args: string[]) => Promise<OpenResult>;
export function homeFile(raw: unknown, home: string): { path: string; reason?: undefined } | { path?: undefined; reason: "missing" | "outside_home" };
export function runsWhenOpened(real: string): boolean;
export function openDefault(real: string, open?: Open): Promise<OpenResult>;
export function openInEditor(real: string, app: string | undefined, open?: Open): Promise<OpenResult>;

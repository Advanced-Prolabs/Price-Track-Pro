import { Logo } from "@/components/logo";
export default ({ children }: { children: React.ReactNode }) => <div className="grid min-h-dvh place-items-center px-5 py-10"><div className="w-full max-w-md"><div className="mb-6"><Logo /></div><main className="rounded-2xl border border-line bg-card p-6 sm:p-8">{children}</main></div></div>;

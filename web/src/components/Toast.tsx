import { CheckCircle2, Info, X, XCircle } from "lucide-react";

export type ToastMessage = {
  id: number;
  kind: "success" | "error" | "info";
  text: string;
};

export function ToastContainer({
  toasts,
  onDismiss,
}: {
  toasts: ToastMessage[];
  onDismiss: (id: number) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="fixed right-5 bottom-5 z-50 flex max-w-sm flex-col gap-2">
      {toasts.map((toast) => {
        const Icon =
          toast.kind === "success"
            ? CheckCircle2
            : toast.kind === "error"
              ? XCircle
              : Info;
        const accent =
          toast.kind === "success"
            ? "border-emerald-200 bg-white text-zinc-900 dark:border-emerald-900/60 dark:bg-zinc-900 dark:text-zinc-100"
            : toast.kind === "error"
              ? "border-rose-200 bg-white text-zinc-900 dark:border-rose-900/60 dark:bg-zinc-900 dark:text-zinc-100"
              : "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100";
        const iconColor =
          toast.kind === "success"
            ? "text-emerald-600 dark:text-emerald-400"
            : toast.kind === "error"
              ? "text-rose-600 dark:text-rose-400"
              : "text-zinc-500 dark:text-zinc-400";
        return (
          <div
            key={toast.id}
            className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm shadow-sm ${accent}`}
          >
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} />
            <span className="flex-1 leading-snug">{toast.text}</span>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

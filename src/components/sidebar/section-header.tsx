import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export function SectionHeader({ title, children, open, onToggle, controls }: {
  title: string;
  children?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  controls: string;
}) {
  return (
    <div className="flex items-center gap-2 pl-2.5 pr-1">
      <h3 className="min-w-0 flex-1 text-xs font-medium text-muted">
        <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={controls}
          className="flex min-h-10 w-full items-center gap-2 rounded-md text-left hover:text-fg focus-visible:outline-2 focus-visible:outline-accent md:min-h-8">
          <ChevronDown aria-hidden className={cn("size-3.5 motion-safe:transition-transform", !open && "-rotate-90")} />
          {title}
        </button>
      </h3>
      {children}
    </div>
  );
}

import { Button } from "@/components/ui/button";

export function PromptSaveConflict({
  remote,
  notSaved,
  currentPrompt,
  savePrompt,
  onConfirm
}: {
  remote?: string;
  notSaved: string;
  currentPrompt: string;
  savePrompt: string;
  onConfirm: () => void;
}) {
  return (
    <div className="nodrag nopan flex flex-col items-start gap-1 text-xs">
      <span role="alert" className="text-destructive">
        {notSaved}
      </span>
      {remote !== undefined && (
        <>
          <span>{currentPrompt}</span>
          <pre className="nowheel max-h-32 w-full overflow-auto whitespace-pre-wrap break-words">
            {remote}
          </pre>
        </>
      )}
      <Button type="button" size="sm" variant="outline" onClick={onConfirm}>
        {savePrompt}
      </Button>
    </div>
  );
}

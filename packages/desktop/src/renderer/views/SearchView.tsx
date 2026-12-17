import type { Dispatch, SetStateAction } from "react";
import type {
  DesktopProjectSummary,
  DesktopSearchResult,
  DesktopSearchResultKind,
  ValidationIssue
} from "@planweave-ai/runtime";
import { FolderOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { AssigneeSurfaceIndex } from "../collaboration/assigneeSurfaceViewModels";
import { SearchResultList } from "../components/SearchResultList";
import type { DesktopSearchCanvasScope, DesktopSearchStatus } from "../hooks/useDesktopSearch";
import type { createTranslator } from "../i18n";

type SearchViewProps = {
  assigneeIndex?: AssigneeSurfaceIndex | null;
  diagnostics: ValidationIssue[];
  handleOpenProject: () => Promise<void>;
  handleSearchResultOpen: (result: DesktopSearchResult) => Promise<void>;
  searchCanvasScope: DesktopSearchCanvasScope;
  searchQuery: string;
  searchResultKinds: DesktopSearchResultKind[];
  searchResults: DesktopSearchResult[];
  searchStatus: DesktopSearchStatus;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  selectedSearchResultKinds: DesktopSearchResultKind[];
  setSearchCanvasScope: Dispatch<SetStateAction<DesktopSearchCanvasScope>>;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  setSearchResultKindEnabled: (kind: DesktopSearchResultKind, enabled: boolean) => void;
  t: ReturnType<typeof createTranslator>;
};

function searchKindLabel(
  kind: DesktopSearchResultKind,
  t: ReturnType<typeof createTranslator>
): string {
  switch (kind) {
    case "task":
      return t("searchKindTask");
    case "block":
      return t("searchKindBlock");
    case "prompt":
      return t("searchKindPrompt");
    case "run_record":
      return t("searchKindRunRecord");
    case "review_attempt":
      return t("searchKindReviewAttempt");
    case "feedback":
      return t("searchKindFeedback");
  }
  const exhaustiveKind: never = kind;
  return exhaustiveKind;
}

function searchStatusLabel(
  status: DesktopSearchStatus,
  t: ReturnType<typeof createTranslator>
): string | null {
  switch (status.phase) {
    case "idle":
      return null;
    case "debouncing":
      return t("searchStatusDebouncing");
    case "summary_loading":
      return t("searchStatusSummaryLoading");
    case "body_loading":
      return `${t("searchStatusBodyLoading")} ${t("searchStatusSummaryCount")}: ${status.summaryResultCount}`;
    case "complete":
      return status.resultCount === 0
        ? null
        : `${t("searchStatusResultCount")}: ${status.resultCount}`;
    case "error":
      return `${t("searchStatusError")}: ${status.message}`;
  }
  const exhaustiveStatus: never = status;
  return exhaustiveStatus;
}

export function SearchView({
  assigneeIndex = null,
  diagnostics,
  handleOpenProject,
  handleSearchResultOpen,
  searchCanvasScope,
  searchQuery,
  searchResultKinds,
  searchResults,
  searchStatus,
  selectedCanvasId,
  selectedProject,
  selectedSearchResultKinds,
  setSearchCanvasScope,
  setSearchQuery,
  setSearchResultKindEnabled,
  t
}: SearchViewProps) {
  const selectedKinds = new Set(selectedSearchResultKinds);
  const hasProject = Boolean(selectedProject);
  const hasQuery = Boolean(searchQuery.trim());
  const statusLabel = searchStatusLabel(searchStatus, t);
  const displayedTruncatedCount =
    searchStatus.phase === "body_loading" && searchStatus.truncated
      ? searchStatus.summaryResultCount
      : searchStatus.phase === "complete" && searchStatus.truncated
        ? searchStatus.resultCount
        : null;
  const promptDiagnostics =
    searchStatus.phase === "complete" &&
    searchStatus.expandedBodySearch &&
    selectedKinds.has("prompt")
      ? diagnostics.filter(({ code }) => code === "prompt_missing" || code === "prompt_read_failed")
      : [];
  const showNoResults =
    searchStatus.phase === "complete" &&
    searchStatus.resultCount === 0 &&
    promptDiagnostics.length === 0;
  const kindLabels: Record<DesktopSearchResultKind, string> = {
    task: searchKindLabel("task", t),
    block: searchKindLabel("block", t),
    prompt: searchKindLabel("prompt", t),
    run_record: searchKindLabel("run_record", t),
    review_attempt: searchKindLabel("review_attempt", t),
    feedback: searchKindLabel("feedback", t)
  };
  const matchSourceLabels = {
    blockBody: t("searchSourceBlockBody"),
    blockTitle: t("searchSourceBlockTitle"),
    feedback: t("searchSourceFeedback"),
    prompt: t("searchSourcePrompt"),
    reviewAttempt: t("searchSourceReviewAttempt"),
    runRecord: t("searchSourceRunRecord"),
    taskBody: t("searchSourceTaskBody"),
    taskTitle: t("searchSourceTaskTitle")
  };
  return (
    <section aria-label={t("search")} className="flex h-full min-h-0 flex-col gap-4">
      <p className="text-sm text-text-muted">{t("searchPlaceholder")}</p>
      <div className="flex flex-col gap-4 rounded-md border border-border/80 bg-surface-raised p-4 shadow-sm">
        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium text-text-strong">{t("query")}</div>
          <Input
            data-testid="search-query-input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-text-muted">{t("searchResultKinds")}</div>
          <div className="flex flex-wrap gap-2">
            {searchResultKinds.map((kind) => {
              const selected = selectedKinds.has(kind);
              return (
                <Button
                  aria-pressed={selected}
                  data-testid={`search-kind-${kind}`}
                  key={kind}
                  size="sm"
                  variant={selected ? "secondary" : "outline"}
                  onClick={() => setSearchResultKindEnabled(kind, !selected)}
                >
                  {searchKindLabel(kind, t)}
                </Button>
              );
            })}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-text-muted">{t("searchCanvasScope")}</div>
          <div className="flex flex-wrap gap-2">
            <Button
              aria-pressed={searchCanvasScope === "all"}
              data-testid="search-scope-all"
              size="sm"
              variant={searchCanvasScope === "all" ? "secondary" : "outline"}
              onClick={() => setSearchCanvasScope("all")}
            >
              {t("searchScopeAllCanvases")}
            </Button>
            <Button
              aria-pressed={searchCanvasScope === "current"}
              data-testid="search-scope-current"
              disabled={!selectedCanvasId}
              size="sm"
              variant={searchCanvasScope === "current" ? "secondary" : "outline"}
              onClick={() => setSearchCanvasScope("current")}
            >
              {t("searchScopeCurrentCanvas")}
            </Button>
          </div>
          {!selectedCanvasId ? (
            <div className="text-xs text-text-muted">{t("searchNoCanvasHint")}</div>
          ) : null}
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {!hasProject ? (
          <div className="flex flex-col gap-3 rounded-md border border-border/80 bg-surface-raised p-4 text-text shadow-sm">
            <div className="text-sm font-medium text-text-strong">{t("searchNoProjectTitle")}</div>
            <div className="text-sm text-text-muted">{t("searchNoProjectDescription")}</div>
            <Button className="w-fit" variant="outline" onClick={() => void handleOpenProject()}>
              <FolderOpenIcon data-icon="inline-start" />
              {t("openProject")}
            </Button>
          </div>
        ) : !hasQuery ? (
          <div className="rounded-md border border-border/80 bg-surface-muted/70 p-4 text-sm text-text-muted">
            {t("searchEmptyHint")}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {promptDiagnostics.length > 0 ? (
              <div
                aria-label={t("searchDiagnostics")}
                className="rounded-md border border-state-warning/60 bg-state-warning-surface p-3 text-sm text-text-strong"
                data-testid="search-prompt-diagnostics"
                role="status"
              >
                {t("searchPromptIncomplete")}
                {promptDiagnostics.map(({ code, path, message }) => (
                  <div className="mt-1 break-all text-xs" key={`${code}-${path ?? ""}-${message}`}>
                    {code} · {path ?? message}
                  </div>
                ))}
              </div>
            ) : null}
            {statusLabel ? (
              <div
                className={`rounded-md border p-3 text-sm ${
                  searchStatus.phase === "error"
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border/80 bg-surface-muted/70 text-text-muted"
                }`}
                data-testid="search-status"
              >
                {statusLabel}
              </div>
            ) : null}
            {displayedTruncatedCount !== null ? (
              <div className="text-sm text-text-muted" data-testid="search-truncated">
                {t("searchTruncatedHint").replace("{count}", String(displayedTruncatedCount))}
              </div>
            ) : null}
            {showNoResults ? (
              <div className="rounded-md border border-border/80 bg-surface-muted/70 p-4 text-sm text-text-muted">
                {t("searchNoResults")}
              </div>
            ) : (
              <SearchResultList
                assigneeIndex={assigneeIndex}
                assigneeLabel={t("assignee")}
                canvasLabel={t("searchResultCanvas")}
                kindLabels={kindLabels}
                matchSourceLabels={matchSourceLabels}
                refLabel={t("searchResultRef")}
                results={searchResults}
                targetLabel={t("searchResultTarget")}
                targetMissingLabel={t("searchTargetMissing")}
                onOpenResult={handleSearchResultOpen}
              />
            )}
          </div>
        )}
      </ScrollArea>
    </section>
  );
}

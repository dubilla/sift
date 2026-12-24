"use client";

import { useEffect, useRef, useState } from "react";
import { formatEmailDate, parseFromHeader } from "@/lib/utils/email";
import { isEmptySearchQuery, parseSearchQuery } from "@/lib/utils/search-query";
import { useUserTimezone } from "@/lib/hooks/useUserTimezone";
import EmailMessage from "./EmailMessage";
import { useBackgroundSync } from "@/lib/hooks/useBackgroundSync";
import { SyncProgress } from "./SyncProgress";
import FilterModal from "./FilterModal";
import CreateAsanaTaskModal from "./CreateAsanaTaskModal";
import CreateTodoistTaskModal from "./CreateTodoistTaskModal";
import CreateCrewTaskModal from "./CreateCrewTaskModal";
import KeyboardShortcutsModal from "./KeyboardShortcutsModal";
import { buildGmailThreadUrl } from "@/lib/utils/gmail-url";
import { getUnsubscribeTarget } from "@/lib/utils/unsubscribe";

interface Thread {
  threadId: string;
  subject: string;
  from: string;
  snippet: string;
  date: string;
  messageCount: number;
  hasUnsubscribe: boolean;
  unsubscribeUrl: string | null;
  latestEmailId: string;
  smartTag: string | null;
  smartTagIcon: string | null;
  smartTagColor: string | null;
}

interface TagStats {
  id: string;
  name: string;
  displayName: string;
  color: string | null;
  icon: string | null;
  count: number;
}

interface EmailMessageData {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
  bodyHtml: string;
  bodyText: string;
  archivedAt?: Date | null;
}

interface ThreadsPage {
  threads: Thread[];
  /** Null when the request had no search. */
  totalMatching: number | null;
}

// The filter the listed threads came from, and how many more match beyond them.
// Tracking the remainder rather than the total keeps it right as rows leave the list.
interface LoadedFilter {
  q: string;
  tag: string | null;
  unloadedCount: number;
}

function countUnloaded(data: ThreadsPage, offset: number): number {
  if (data.totalMatching === null) return 0;
  return Math.max(0, data.totalMatching - offset - data.threads.length);
}

function archiveToastMessage(archived: number, failed: number): string {
  if (failed > 0) {
    const total = archived + failed;
    return `Archived ${archived.toLocaleString()} of ${total.toLocaleString()}. ${failed.toLocaleString()} couldn't be archived.`;
  }
  if (archived === 0) return "Nothing left to archive";
  return `Archived ${archived.toLocaleString()} ${archived === 1 ? "thread" : "threads"}`;
}

export default function EmailList({ userEmail }: { userEmail: string }) {
  const timezone = useUserTimezone();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [archivingIds, setArchivingIds] = useState<Set<string>>(new Set());
  const [unsubscribingIds, setUnsubscribingIds] = useState<Set<string>>(new Set());
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(new Set());
  const [threadMessages, setThreadMessages] = useState<Record<string, EmailMessageData[]>>({});
  const [loadingThreads, setLoadingThreads] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set());
  const [lastClickedIndex, setLastClickedIndex] = useState<number | null>(null);
  const [bulkArchiving, setBulkArchiving] = useState(false);
  const [loadedFilter, setLoadedFilter] = useState<LoadedFilter | null>(null);
  const [allMatchingSelected, setAllMatchingSelected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const [selectedSender, setSelectedSender] = useState<{ email: string; name: string } | null>(null);
  const [asanaModalOpen, setAsanaModalOpen] = useState(false);
  const [selectedEmailForTask, setSelectedEmailForTask] = useState<{
    id: string;
    subject: string;
    from: string;
    snippet: string;
  } | null>(null);
  const [activeTagFilter, setActiveTagFilter] = useState<string | null>(null);
  const [tagStats, setTagStats] = useState<TagStats[]>([]);
  const classifyAbortRef = useRef<AbortController | null>(null);
  const [classifying, setClassifying] = useState(false);
  const [classifyStatus, setClassifyStatus] = useState<{
    stage: "idle" | "classifying" | "success";
    classified: number;
    total: number;
    activeButton: "batch" | "all" | null;
  }>({ stage: "idle", classified: 0, total: 0, activeButton: null });
  const [unclassifiedCount, setUnclassifiedCount] = useState<number>(0);
  const [openMenuThreadId, setOpenMenuThreadId] = useState<string | null>(null);
  const [taskManager, setTaskManager] = useState<string>("asana");
  const [todoistModalOpen, setTodoistModalOpen] = useState(false);
  const [crewModalOpen, setCrewModalOpen] = useState(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  const [readerConnected, setReaderConnected] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchMounted = useRef(false);
  const fetchSeq = useRef(0);
  // Lets a slow bulk archive see the filter on screen when it finishes
  const currentFilter = useRef({ q: searchQuery, tag: activeTagFilter });
  currentFilter.current = { q: searchQuery, tag: activeTagFilter };
  const rowRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());

  const { syncState, startSync } = useBackgroundSync();

  const fetchTagStats = async () => {
    try {
      const response = await fetch("/api/emails/classify");
      const data = await response.json();
      if (data.tags) {
        setTagStats(data.tags);
      }
      if (typeof data.unclassified === "number") {
        setUnclassifiedCount(data.unclassified);
      }
    } catch (err) {
      console.error("Failed to fetch tag stats:", err);
    }
  };

  const handleStopClassification = () => {
    classifyAbortRef.current?.abort();
  };

  const handleClassifyEmails = async (classifyAll: boolean = false) => {
    const abortController = new AbortController();
    classifyAbortRef.current = abortController;

    setClassifying(true);
    setClassifyStatus({ stage: "classifying", classified: 0, total: 0, activeButton: classifyAll ? "all" : "batch" });

    let finalClassified = 0;
    let finalTotal = 0;
    const activeButton = classifyAll ? "all" : "batch";

    try {
      const response = await fetch("/api/emails/classify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 50, classifyAll }),
        signal: abortController.signal,
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error((err as { error?: string }).error || "Classification failed");
      }
      if (!response.body) throw new Error("No response body");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            if (event.type === "start") {
              setClassifyStatus({ stage: "classifying", classified: 0, total: event.total, activeButton });
              finalTotal = event.total;
            } else if (event.type === "progress") {
              setClassifyStatus({ stage: "classifying", classified: event.classified, total: event.total, activeButton });
              setUnclassifiedCount((prev) => Math.max(0, prev - (event.tag ? 1 : 0)));
              finalClassified = event.classified;
              finalTotal = event.total;
            } else if (event.type === "done") {
              finalClassified = event.classified;
              finalTotal = event.total;
            }
          } catch {
            // ignore malformed lines
          }
        }
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        console.error("Failed to classify emails:", err);
      }
    } finally {
      classifyAbortRef.current = null;
      setClassifying(false);
    }

    // Show success (or partial success if stopped early) if anything was classified
    if (finalClassified > 0 || finalTotal > 0) {
      setClassifyStatus({ stage: "success", classified: finalClassified, total: finalTotal, activeButton });
      await fetchTagStats();
      await fetchThreads(1, false);
      setTimeout(() => {
        setClassifyStatus({ stage: "idle", classified: 0, total: 0, activeButton: null });
      }, 3000);
    } else {
      setClassifyStatus({ stage: "idle", classified: 0, total: 0, activeButton: null });
    }
  };

  const buildThreadsUrl = (pageNum: number, tag: string | null, q: string, offset?: number) => {
    const params = new URLSearchParams({ page: String(pageNum), limit: "100" });
    if (offset !== undefined) params.set("offset", String(offset));
    if (tag) params.set("tag", tag);
    if (q) params.set("q", q);
    return `/api/threads?${params.toString()}`;
  };

  const fetchThreads = async (
    pageNum: number = 1,
    append: boolean = false,
    tagFilter?: string | null,
    query?: string
  ) => {
    const seq = ++fetchSeq.current;
    try {
      const tag = tagFilter !== undefined ? tagFilter : activeTagFilter;
      const q = query !== undefined ? query : searchQuery;
      // Resume from what's still listed: archived rows shift the later ones up
      const offset = append ? threads.length : undefined;
      const response = await fetch(buildThreadsUrl(pageNum, tag, q, offset));
      const data = await response.json();
      if (seq !== fetchSeq.current) return;
      if (data.threads) {
        setThreads(prev => append ? [...prev, ...data.threads] : data.threads);
        setHasMore(data.hasMore);
        setPage(pageNum);
        setLoadedFilter({ q, tag, unloadedCount: countUnloaded(data, offset ?? 0) });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch threads");
      setTimeout(() => setError(null), 5000);
    }
  };

  const clearSelection = () => {
    setSelectedThreadIds(new Set());
    setAllMatchingSelected(false);
  };

  const handleTagFilterChange = async (tagName: string | null) => {
    setActiveTagFilter(tagName);
    clearSelection();
    setPage(1);
    await fetchThreads(1, false, tagName);
  };

  const loadMore = async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    await fetchThreads(page + 1, true);
    setLoadingMore(false);
  };

  const handleArchiveThread = async (threadId: string) => {
    setArchivingIds((prev) => new Set(prev).add(threadId));

    const originalThreads = [...threads];
    setThreads((prev) => prev.filter((t) => t.threadId !== threadId));

    try {
      const response = await fetch(`/api/threads/${threadId}/archive`, {
        method: "POST",
      });

      if (!response.ok) {
        throw new Error("Failed to archive thread");
      }

      window.dispatchEvent(new CustomEvent("emailArchived"));
    } catch (err) {
      setThreads(originalThreads);
      setError(err instanceof Error ? err.message : "Failed to archive thread");
      setTimeout(() => setError(null), 5000);
    } finally {
      setArchivingIds((prev) => {
        const next = new Set(prev);
        next.delete(threadId);
        return next;
      });
    }
  };

  const handleUnsubscribe = async (thread: Thread) => {
    const target = getUnsubscribeTarget(thread.unsubscribeUrl, userEmail);
    if (!target) return;

    const { threadId, latestEmailId } = thread;
    window.open(target.href, "_blank", "noopener,noreferrer");

    setUnsubscribingIds((prev) => new Set(prev).add(latestEmailId));
    const index = threads.findIndex((t) => t.threadId === threadId);
    setThreads((prev) => prev.filter((t) => t.threadId !== threadId));

    try {
      const response = await fetch(`/api/emails/${latestEmailId}/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openedInClient: true }),
      });

      if (!response.ok) {
        throw new Error("Failed to archive thread");
      }

      showToast(
        target.kind === "email"
          ? "Archived. Send the email in the new tab to unsubscribe."
          : "Archived. Finish unsubscribing in the new tab."
      );
      window.dispatchEvent(new CustomEvent("emailArchived"));
    } catch {
      setThreads((prev) =>
        prev.some((t) => t.threadId === threadId)
          ? prev
          : [...prev.slice(0, index), thread, ...prev.slice(index)]
      );
      showToast("Couldn't archive this email. You can still unsubscribe in the new tab.");
    } finally {
      setUnsubscribingIds((prev) => {
        const next = new Set(prev);
        next.delete(latestEmailId);
        return next;
      });
    }
  };

  const handleOpenFilterModal = (fromHeader: string) => {
    const { email, name } = parseFromHeader(fromHeader);
    setSelectedSender({ email, name });
    setFilterModalOpen(true);
  };

  const handleOpenTaskModal = (thread: Thread) => {
    setSelectedEmailForTask({
      id: thread.latestEmailId,
      subject: thread.subject,
      from: thread.from,
      snippet: thread.snippet,
    });
    if (taskManager === "todoist") {
      setTodoistModalOpen(true);
    } else if (taskManager === "crew") {
      setCrewModalOpen(true);
    } else {
      setAsanaModalOpen(true);
    }
  };

  const handleCreateFilter = async (applyToExisting: boolean) => {
    if (!selectedSender) return;

    try {
      const response = await fetch("/api/filters/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderEmail: selectedSender.email,
          applyToExisting,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Failed to create filter");
      }

      // If applying to existing, remove those threads from the list
      if (applyToExisting) {
        setThreads((prev) =>
          prev.filter((t) => {
            const { email } = parseFromHeader(t.from);
            return email !== selectedSender.email;
          })
        );
        window.dispatchEvent(new CustomEvent("emailArchived"));
      }

      // Show success message
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create filter");
      setTimeout(() => setError(null), 5000);
      throw err;
    }
  };

  const handleArchiveMessage = async (emailId: string, threadId: string) => {
    setArchivingIds((prev) => new Set(prev).add(emailId));

    try {
      const response = await fetch(`/api/emails/${emailId}/archive`, {
        method: "POST",
      });

      if (!response.ok) {
        throw new Error("Failed to archive message");
      }

      setThreadMessages((prev) => {
        const updated = { ...prev };
        if (updated[threadId]) {
          updated[threadId] = updated[threadId].filter((msg) => msg.id !== emailId);
          if (updated[threadId].length === 0) {
            setThreads((threads) => threads.filter((t) => t.threadId !== threadId));
            setExpandedThreads((exp) => {
              const next = new Set(exp);
              next.delete(threadId);
              return next;
            });
          }
        }
        return updated;
      });

      window.dispatchEvent(new CustomEvent("emailArchived"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to archive message");
      setTimeout(() => setError(null), 5000);
    } finally {
      setArchivingIds((prev) => {
        const next = new Set(prev);
        next.delete(emailId);
        return next;
      });
    }
  };

  const allLoadedSelected =
    threads.length > 0 && (allMatchingSelected || threads.every((t) => selectedThreadIds.has(t.threadId)));
  const matchingCount = threads.length + (loadedFilter?.unloadedCount ?? 0);
  const selectedCount = allMatchingSelected ? matchingCount : selectedThreadIds.size;
  // While a new search or tag is still loading, the listed threads belong to the old one
  const canSelectAllMatching =
    allLoadedSelected &&
    loadedFilter !== null &&
    loadedFilter.unloadedCount > 0 &&
    loadedFilter.q === searchQuery &&
    loadedFilter.tag === activeTagFilter &&
    !isEmptySearchQuery(parseSearchQuery(searchQuery));

  const handleCheckboxClick = (threadId: string, index: number, shiftKey: boolean) => {
    // Changing one row after "select all matching" falls back to the listed threads
    const next = new Set(allMatchingSelected ? threads.map((t) => t.threadId) : selectedThreadIds);
    if (shiftKey && lastClickedIndex !== null) {
      const start = Math.min(lastClickedIndex, index);
      const end = Math.max(lastClickedIndex, index);
      threads.slice(start, end + 1).forEach((thread) => next.add(thread.threadId));
    } else if (next.has(threadId)) {
      next.delete(threadId);
    } else {
      next.add(threadId);
    }
    setSelectedThreadIds(next);
    setAllMatchingSelected(false);
    setLastClickedIndex(index);
  };

  const handleSelectAll = () => {
    if (allLoadedSelected) {
      clearSelection();
    } else {
      setSelectedThreadIds(new Set(threads.map((t) => t.threadId)));
    }
  };

  const showToast = (message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  };

  const requestBulkArchive = async (
    body: { threadIds: string[] } | { q: string; tag: string | null }
  ): Promise<{ archivedThreadCount: number; failedThreadCount: number }> => {
    const response = await fetch('/api/threads/bulk-archive', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error('Failed to bulk archive threads');
    }

    return response.json();
  };

  const refreshThreads = () =>
    fetchThreads(1, false, currentFilter.current.tag, currentFilter.current.q);

  const handleArchiveAllMatching = async () => {
    if (!loadedFilter) return;

    const { q, tag } = loadedFilter;
    setBulkArchiving(true);

    try {
      const { archivedThreadCount, failedThreadCount } = await requestBulkArchive({ q, tag });
      showToast(archiveToastMessage(archivedThreadCount, failedThreadCount));
      window.dispatchEvent(new CustomEvent('emailArchived'));
      if (currentFilter.current.q === q && currentFilter.current.tag === tag) clearSelection();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to bulk archive threads');
      setTimeout(() => setError(null), 5000);
    }

    await refreshThreads();
    setBulkArchiving(false);
  };

  const handleBulkArchive = async () => {
    if (allMatchingSelected) return handleArchiveAllMatching();
    if (selectedThreadIds.size === 0) return;

    setBulkArchiving(true);
    const threadIdsToArchive = Array.from(selectedThreadIds);
    const listEmptied = allLoadedSelected && hasMore;

    const originalThreads = [...threads];
    setThreads((prev) => prev.filter((t) => !selectedThreadIds.has(t.threadId)));
    clearSelection();

    try {
      const { archivedThreadCount, failedThreadCount } = await requestBulkArchive({
        threadIds: threadIdsToArchive,
      });
      showToast(archiveToastMessage(archivedThreadCount, failedThreadCount));
      window.dispatchEvent(new CustomEvent('emailArchived'));
      if (failedThreadCount > 0 || listEmptied) await refreshThreads();
    } catch (err) {
      setThreads(originalThreads);
      setError(err instanceof Error ? err.message : 'Failed to bulk archive threads');
      setTimeout(() => setError(null), 5000);
    } finally {
      setBulkArchiving(false);
    }
  };

  const toggleThread = async (threadId: string) => {
    const isExpanded = expandedThreads.has(threadId);

    if (isExpanded) {
      setExpandedThreads((prev) => {
        const next = new Set(prev);
        next.delete(threadId);
        return next;
      });
    } else {
      setExpandedThreads((prev) => new Set(prev).add(threadId));

      if (!threadMessages[threadId]) {
        setLoadingThreads((prev) => new Set(prev).add(threadId));

        try {
          const response = await fetch(`/api/threads/${threadId}/messages`);
          const data = await response.json();

          if (data.messages) {
            setThreadMessages((prev) => ({
              ...prev,
              [threadId]: data.messages,
            }));
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : "Failed to load thread messages");
          setTimeout(() => setError(null), 5000);
          setExpandedThreads((prev) => {
            const next = new Set(prev);
            next.delete(threadId);
            return next;
          });
        } finally {
          setLoadingThreads((prev) => {
            const next = new Set(prev);
            next.delete(threadId);
            return next;
          });
        }
      }
    }
  };

  useEffect(() => {
    fetch("/api/user-settings")
      .then((res) => res.json())
      .then((data) => {
        if (data.settings?.taskManager) {
          setTaskManager(data.settings.taskManager);
        }
      })
      .catch((err) => console.error("Error loading task manager preference:", err));
  }, []);

  useEffect(() => {
    fetch("/api/reader/status")
      .then((res) => res.json())
      .then((data) => setReaderConnected(Boolean(data.connected)))
      .catch((err) => console.error("Error loading Reader status:", err));
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function initialize() {
      try {
        const initialQuery = new URLSearchParams(window.location.search).get("q") ?? "";
        if (initialQuery) {
          setSearchInput(initialQuery);
          setSearchQuery(initialQuery);
        }
        const response = await fetch(buildThreadsUrl(1, null, initialQuery));
        const data = await response.json();

        if (cancelled) return;

        if (data.threads && (data.threads.length > 0 || initialQuery)) {
          setThreads(data.threads);
          setHasMore(data.hasMore);
          setPage(1);
          setLoadedFilter({ q: initialQuery, tag: null, unloadedCount: countUnloaded(data, 0) });
          setLoading(false);
          fetchTagStats();

          startSync();
        } else {
          setSyncing(true);
          const syncResponse = await fetch("/api/emails/sync", {
            method: "POST",
          });
          const syncData = await syncResponse.json();

          if (cancelled) return;

          await fetchThreads(1, false);
          setSyncing(false);
          setLoading(false);

          if (syncData.nextPageToken) {
            startSync();
          }
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "An error occurred");
        setLoading(false);
        setSyncing(false);
      }
    }

    initialize();

    const syncInterval = setInterval(() => {
      if (!cancelled) {
        startSync();
      }
    }, 5 * 60 * 1000);

    return () => {
      cancelled = true;
      clearInterval(syncInterval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startSync]);


  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!searchMounted.current) {
      searchMounted.current = true;
      return;
    }
    const url = new URL(window.location.href);
    if (searchQuery) {
      url.searchParams.set("q", searchQuery);
    } else {
      url.searchParams.delete("q");
    }
    window.history.replaceState(window.history.state, "", url);
    clearSelection();
    setLastClickedIndex(null);
    fetchThreads(1, false, undefined, searchQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery]);

  useEffect(() => {
    if (threads.length === 0) {
      if (highlightedIndex !== null) setHighlightedIndex(null);
      return;
    }
    if (highlightedIndex !== null && highlightedIndex >= threads.length) {
      setHighlightedIndex(threads.length - 1);
    }
  }, [threads.length, highlightedIndex]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (filterModalOpen || asanaModalOpen || todoistModalOpen || crewModalOpen || shortcutsModalOpen) {
        return;
      }

      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
          return;
        }
      }

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsModalOpen(true);
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (threads.length === 0) return;

      const key = e.key;

      if (key === "j" || key === "ArrowDown") {
        e.preventDefault();
        const next = highlightedIndex === null ? 0 : Math.min(highlightedIndex + 1, threads.length - 1);
        setHighlightedIndex(next);
        rowRefs.current.get(threads[next].threadId)?.scrollIntoView({ block: "nearest" });
      } else if (key === "k" || key === "ArrowUp") {
        e.preventDefault();
        const next = highlightedIndex === null ? 0 : Math.max(highlightedIndex - 1, 0);
        setHighlightedIndex(next);
        rowRefs.current.get(threads[next].threadId)?.scrollIntoView({ block: "nearest" });
      } else if (key === "e") {
        e.preventDefault();
        const targetIndex = highlightedIndex ?? 0;
        const targetThread = threads[targetIndex];
        if (targetThread && !archivingIds.has(targetThread.threadId)) {
          handleArchiveThread(targetThread.threadId);
        }
      } else if (key === "u") {
        const targetThread = highlightedIndex === null ? undefined : threads[highlightedIndex];
        if (
          targetThread?.hasUnsubscribe &&
          !e.repeat &&
          !unsubscribingIds.has(targetThread.latestEmailId)
        ) {
          e.preventDefault();
          handleUnsubscribe(targetThread);
        }
      } else if (key === "t") {
        e.preventDefault();
        const targetIndex = highlightedIndex ?? 0;
        const targetThread = threads[targetIndex];
        if (targetThread) {
          handleOpenTaskModal(targetThread);
        }
      } else if (key === "r") {
        e.preventDefault();
        const targetIndex = highlightedIndex ?? 0;
        const targetThread = threads[targetIndex];
        if (targetThread) {
          window.open(
            buildGmailThreadUrl(targetThread.threadId, userEmail),
            "_blank",
            "noopener,noreferrer"
          );
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, highlightedIndex, archivingIds, unsubscribingIds, filterModalOpen, asanaModalOpen, todoistModalOpen, crewModalOpen, shortcutsModalOpen, userEmail]);

  if (loading || syncing) {
    return (
      <div className="bg-white rounded-2xl shadow-lg border border-slate-200 p-8">
        <div className="text-center">
          <div className="inline-block h-10 w-10 animate-spin rounded-full border-4 border-solid border-blue-600 border-r-transparent mb-4"></div>
          <p className="text-slate-700 font-semibold text-base">
            {syncing ? "Syncing emails..." : "Loading inbox..."}
          </p>
          <p className="text-slate-500 text-sm mt-1">Please wait</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-2xl shadow-lg border border-red-200 p-8">
        <div className="text-center">
          <div className="text-2xl font-bold text-red-600 mb-2">Error</div>
          <p className="text-slate-600 text-sm">{error}</p>
        </div>
      </div>
    );
  }

  const toastElement = toast && (
    <div
      role="status"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-3 rounded-lg bg-slate-900 text-white text-sm font-semibold shadow-lg"
    >
      {toast}
    </div>
  );

  if (threads.length === 0 && !searchQuery && !activeTagFilter) {
    return (
      <>
        {toastElement}
        <div className="bg-white rounded-2xl shadow-lg border border-green-200 p-12 animate-slide-in">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-20 h-20 bg-green-500 rounded-full mb-4 shadow-lg">
              <svg
                className="w-10 h-10 text-white"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                strokeWidth={2.5}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M5 13l4 4L19 7"
                />
              </svg>
            </div>
            <h2 className="text-3xl font-bold text-green-600 mb-2" style={{ letterSpacing: '-0.02em' }}>
              Inbox Zero
            </h2>
            <p className="text-slate-600 text-base">All emails processed</p>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {toastElement}
      <SyncProgress
        currentCount={syncState.currentCount}
        totalCount={syncState.totalCount}
        isSyncing={syncState.isSyncing}
      />
      <div className="mb-3 flex justify-end gap-2">
        {/* Stop button — appears during classification */}
        {classifyStatus.stage === "classifying" && (
          <button
            onClick={handleStopClassification}
            className="px-3 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all flex items-center gap-1.5 shadow-sm bg-white border border-slate-300 text-slate-600 hover:bg-slate-50 hover:border-slate-400"
            title="Stop classification"
          >
            <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24">
              <rect x="4" y="4" width="16" height="16" rx="2" />
            </svg>
            <span className="hidden sm:inline">Stop</span>
          </button>
        )}

        {/* Classify 50 button — grays out when Classify All is active */}
        {classifyStatus.activeButton !== "all" && (
          <button
            onClick={() => handleClassifyEmails(false)}
            disabled={classifying}
            className={`px-3 sm:px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all disabled:cursor-not-allowed flex items-center gap-1.5 shadow-sm btn-action ${
              classifyStatus.stage === "success" && classifyStatus.activeButton === "batch"
                ? "bg-green-600 text-white"
                : classifyStatus.activeButton === "batch"
                ? "bg-purple-600 text-white"
                : "bg-purple-600 text-white hover:bg-purple-700"
            }`}
            title="Classify next 50 untagged emails using AI"
          >
            {classifyStatus.stage === "classifying" && classifyStatus.activeButton === "batch" ? (
              <>
                <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-solid border-white border-r-transparent"></span>
                <span className="hidden sm:inline">
                  {classifyStatus.total > 0
                    ? `Classifying ${classifyStatus.classified} / ${classifyStatus.total}`
                    : "Classifying..."}
                </span>
                <span className="sm:hidden">Classifying</span>
              </>
            ) : classifyStatus.stage === "success" && classifyStatus.activeButton === "batch" ? (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                </svg>
                <span className="hidden sm:inline">Classified {classifyStatus.classified}</span>
                <span className="sm:hidden">Done</span>
              </>
            ) : (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
                </svg>
                <span className="hidden sm:inline">Classify 50</span>
                <span className="sm:hidden">Classify</span>
              </>
            )}
          </button>
        )}

        {/* Classify All button — grays out when Classify 50 is active */}
        {classifyStatus.activeButton !== "batch" && (
          <button
            onClick={() => handleClassifyEmails(true)}
            disabled={classifying}
            className={`px-3 sm:px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all disabled:cursor-not-allowed flex items-center gap-1.5 shadow-sm btn-action ${
              classifyStatus.stage === "success" && classifyStatus.activeButton === "all"
                ? "bg-green-600 text-white"
                : classifyStatus.activeButton === "all"
                ? "bg-indigo-600 text-white"
                : "bg-indigo-600 text-white hover:bg-indigo-700"
            }`}
            title="Classify ALL untagged emails using AI (may take a while)"
          >
            {classifyStatus.stage === "classifying" && classifyStatus.activeButton === "all" ? (
              <>
                <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-solid border-white border-r-transparent"></span>
                <span className="hidden sm:inline">
                  {classifyStatus.total > 0
                    ? `Classifying ${classifyStatus.classified} / ${classifyStatus.total}`
                    : "Classifying..."}
                </span>
                <span className="sm:hidden">Classifying</span>
              </>
            ) : classifyStatus.stage === "success" && classifyStatus.activeButton === "all" ? (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                </svg>
                <span className="hidden sm:inline">Classified {classifyStatus.classified}</span>
                <span className="sm:hidden">Done</span>
              </>
            ) : (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span className="hidden sm:inline">Classify All</span>
                <span className="sm:hidden">All</span>
              </>
            )}
          </button>
        )}
      </div>
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 mb-3 p-3">
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => handleTagFilterChange(null)}
            className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all shadow-sm btn-action ${
              activeTagFilter === null
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-700 hover:bg-slate-50 border border-slate-200"
            }`}
          >
            All
          </button>
          {tagStats.map((tag) => (
            <button
              key={tag.id}
              onClick={() => handleTagFilterChange(tag.name)}
              className={`px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all shadow-sm btn-action flex items-center gap-1.5 ${
                activeTagFilter === tag.name
                  ? "bg-blue-600 text-white"
                  : "bg-white text-slate-700 hover:bg-slate-50 border border-slate-200"
              }`}
            >
              <span className="text-sm hidden sm:inline">{tag.icon}</span>
              <span>{tag.displayName}</span>
              {tag.count > 0 && (
                <span className={`px-1.5 py-0.5 rounded-full text-xs font-bold ${
                  activeTagFilter === tag.name
                    ? "bg-white/30 text-white"
                    : "bg-slate-100 text-slate-600"
                }`}>
                  {tag.count}
                </span>
              )}
            </button>
          ))}
          {unclassifiedCount > 0 && (
            <button
              onClick={() => handleTagFilterChange("unclassified")}
              className={`px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all shadow-sm btn-action flex items-center gap-1.5 ${
                activeTagFilter === "unclassified"
                  ? "bg-blue-600 text-white"
                  : "bg-white text-slate-500 hover:bg-slate-50 border border-slate-200"
              }`}
            >
              <span className="text-sm hidden sm:inline">❓</span>
              <span>Unclassified</span>
              <span className={`px-1.5 py-0.5 rounded-full text-xs font-bold ${
                activeTagFilter === "unclassified"
                  ? "bg-white/30 text-white"
                  : "bg-slate-100 text-slate-500"
              }`}>
                {unclassifiedCount}
              </span>
            </button>
          )}
        </div>
      </div>
      <div className="mb-3">
        <input
          ref={searchInputRef}
          type="search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setSearchInput("");
              setSearchQuery("");
              e.currentTarget.blur();
            }
          }}
          placeholder='Search inbox: try from:name or subject:"your order" (press / to focus, ? for shortcuts)'
          aria-label="Search inbox"
          className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      </div>
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        {threads.length === 0 && (
          <div className="p-8 text-center">
            <p className="text-slate-700 font-semibold text-base">
              {searchQuery ? "Nothing matches that search" : "Nothing here"}
            </p>
            <p className="text-slate-500 text-sm mt-1">
              {searchQuery ? "Try fewer words, or clear the search with Esc." : "No threads under this tag."}
            </p>
          </div>
        )}
        {threads.length > 0 && (
          <div className="sticky top-0 z-10 bg-slate-50 border-b border-slate-200 px-3 py-2 sm:px-4 sm:py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 sm:gap-3">
                <input
                  type="checkbox"
                  checked={allLoadedSelected}
                  onChange={handleSelectAll}
                  className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500 cursor-pointer"
                  title="Select all"
                />
                <span className="text-xs sm:text-sm text-slate-700 font-semibold">
                  {selectedCount > 0
                    ? `${selectedCount.toLocaleString()} selected`
                    : 'Select all'}
                </span>
              </div>
              {selectedCount > 0 && (
                <button
                  onClick={handleBulkArchive}
                  disabled={bulkArchiving}
                  className="flex items-center gap-1.5 px-3 sm:px-4 py-1.5 sm:py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed btn-action font-semibold text-xs sm:text-sm"
                >
                  <svg
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    strokeWidth={2.5}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"
                    />
                  </svg>
                  <span>
                    {bulkArchiving ? 'Archiving...' : `Archive ${selectedCount.toLocaleString()}`}
                  </span>
                </button>
              )}
            </div>
            {(allMatchingSelected || canSelectAllMatching) && (
              <div className="mt-2 px-3 py-2 rounded-lg bg-blue-50 text-center text-xs sm:text-sm text-slate-700">
                {allMatchingSelected
                  ? `All ${matchingCount.toLocaleString()} threads matching this search are selected.`
                  : `All ${threads.length.toLocaleString()} threads on this page are selected.`}{' '}
                <button
                  onClick={allMatchingSelected ? clearSelection : () => setAllMatchingSelected(true)}
                  disabled={bulkArchiving}
                  className="font-semibold text-blue-700 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {allMatchingSelected
                    ? 'Clear selection'
                    : `Select all ${matchingCount.toLocaleString()} threads matching this search`}
                </button>
              </div>
            )}
          </div>
        )}
        <div className="divide-y divide-gray-200">
          {threads.map((thread, index) => {
          const sender = parseFromHeader(thread.from);
          const isArchiving = archivingIds.has(thread.threadId);
          const isUnsubscribing = unsubscribingIds.has(thread.latestEmailId);
          const isExpanded = expandedThreads.has(thread.threadId);
          const isSelected = allMatchingSelected || selectedThreadIds.has(thread.threadId);
          const isHighlighted = highlightedIndex === index;
          return (
            <div
              key={thread.threadId}
              ref={(el) => {
                if (el) {
                  rowRefs.current.set(thread.threadId, el);
                } else {
                  rowRefs.current.delete(thread.threadId);
                }
              }}
              className={`transition-all ${
                isSelected
                  ? 'bg-blue-50 border-l-2 border-blue-500'
                  : isHighlighted
                  ? 'bg-slate-100 ring-2 ring-inset ring-blue-400'
                  : 'hover:bg-slate-50'
              }`}
            >
              <div className="p-3 sm:p-4">
                <div className="flex items-start gap-2 sm:gap-3">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => {}}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCheckboxClick(thread.threadId, index, e.shiftKey);
                    }}
                    className="w-4 h-4 mt-1 text-blue-600 border-slate-300 rounded focus:ring-blue-500 flex-shrink-0 cursor-pointer"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <div
                        className="flex-1 min-w-0 cursor-pointer"
                        onClick={() => toggleThread(thread.threadId)}
                      >
                        <div className="flex items-baseline gap-1.5 sm:gap-2 mb-0.5 flex-wrap">
                          {thread.smartTag && thread.smartTagIcon && (
                            <span
                              className="text-xs sm:text-sm flex-shrink-0 hidden sm:inline"
                              title={thread.smartTag}
                            >
                              {thread.smartTagIcon}
                            </span>
                          )}
                          <span className="font-semibold text-slate-900 text-sm sm:text-base truncate">
                            {sender.name}
                          </span>
                          {thread.messageCount > 1 && (
                            <span className="text-xs text-slate-600 bg-slate-200 px-1.5 py-0.5 rounded flex-shrink-0 font-semibold">
                              {thread.messageCount}
                            </span>
                          )}
                          <span className="text-xs text-slate-500 flex-shrink-0">
                            {formatEmailDate(thread.date, timezone)}
                          </span>
                        </div>
                        <h3 className="text-sm sm:text-base font-semibold text-slate-800 mb-0.5 truncate">
                          {thread.subject || "(no subject)"}
                        </h3>
                      </div>
                      <div className="flex gap-1 sm:gap-1.5 flex-shrink-0">
                    {/* Mobile: More menu + Archive */}
                    <div className="sm:hidden relative">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuThreadId(openMenuThreadId === thread.threadId ? null : thread.threadId);
                        }}
                        className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-all btn-action border border-slate-200"
                        title="More actions"
                      >
                        <svg
                          className="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          strokeWidth={2.5}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z"
                          />
                        </svg>
                      </button>
                      {openMenuThreadId === thread.threadId && (
                        <>
                          <div
                            className="fixed inset-0 z-10"
                            onClick={() => setOpenMenuThreadId(null)}
                          />
                          <div className="absolute right-0 top-full mt-1 z-20 bg-white rounded-lg shadow-lg border border-slate-200 py-1 min-w-[160px]">
                            <a
                              href={buildGmailThreadUrl(thread.threadId, userEmail)}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenMenuThreadId(null);
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-blue-700 hover:bg-blue-50 flex items-center gap-2"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                              </svg>
                              Open in Gmail
                            </a>
                            {thread.messageCount > 1 && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleThread(thread.threadId);
                                  setOpenMenuThreadId(null);
                                }}
                                className="w-full px-4 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                                </svg>
                                {isExpanded ? "Collapse" : "Expand"}
                              </button>
                            )}
                            {thread.hasUnsubscribe && thread.unsubscribeUrl && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleUnsubscribe(thread);
                                  setOpenMenuThreadId(null);
                                }}
                                disabled={isUnsubscribing}
                                className="w-full px-4 py-2 text-left text-sm text-orange-700 hover:bg-orange-50 flex items-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
                                </svg>
                                Unsubscribe
                              </button>
                            )}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenTaskModal(thread);
                                setOpenMenuThreadId(null);
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                            >
                              {taskManager === "todoist" ? (
                                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                                  <path d="M21 3H3v18h18V3zm-2.5 7.5l-5.25 3-5.25-3V8l5.25 3 5.25-3v2.5z" />
                                </svg>
                              ) : taskManager === "crew" ? (
                                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                                  <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                                </svg>
                              ) : (
                                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                                  <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 3.75a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm-4.58 7.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm9.16 0a2.5 2.5 0 110 5 2.5 2.5 0 010-5z" />
                                </svg>
                              )}
                              Create task
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenFilterModal(thread.from);
                                setOpenMenuThreadId(null);
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
                              </svg>
                              Create filter
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    <button
                      onClick={() => handleArchiveThread(thread.threadId)}
                      disabled={isArchiving}
                      className="sm:hidden p-1.5 bg-green-600 text-white hover:bg-green-700 rounded-lg transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed btn-action flex items-center justify-center"
                      title="Archive"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        strokeWidth={2.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M5 13l4 4L19 7"
                        />
                      </svg>
                    </button>

                    {/* Desktop: All buttons visible */}
                    {thread.messageCount > 1 && (
                      <button
                        onClick={() => toggleThread(thread.threadId)}
                        className="hidden sm:flex p-1.5 sm:p-2 text-slate-500 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-all btn-action border border-slate-200 items-center justify-center"
                        title={isExpanded ? "Collapse" : "Expand"}
                      >
                        <svg
                          className={`w-4 h-4 transition-transform ${
                            isExpanded ? "rotate-180" : ""
                          }`}
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          strokeWidth={2.5}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M19 9l-7 7-7-7"
                          />
                        </svg>
                      </button>
                    )}
                    {thread.hasUnsubscribe && thread.unsubscribeUrl && (
                      <button
                        onClick={() => handleUnsubscribe(thread)}
                        disabled={isUnsubscribing}
                        className="hidden sm:flex p-1.5 sm:p-2 bg-orange-600 text-white hover:bg-orange-700 rounded-lg transition-all shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed btn-action items-center justify-center"
                        title="Unsubscribe and archive (u)"
                      >
                        <svg
                          className="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          strokeWidth={2.5}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
                          />
                        </svg>
                      </button>
                    )}
                    <button
                      onClick={() => handleOpenTaskModal(thread)}
                      className="hidden sm:flex p-1.5 sm:p-2 bg-pink-600 text-white hover:bg-pink-700 rounded-lg transition-all shadow-sm btn-action items-center justify-center"
                      title="Create task"
                    >
                      {taskManager === "todoist" ? (
                        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M21 3H3v18h18V3zm-2.5 7.5l-5.25 3-5.25-3V8l5.25 3 5.25-3v2.5z" />
                        </svg>
                      ) : taskManager === "crew" ? (
                        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                        </svg>
                      ) : (
                        <svg
                          className="w-4 h-4"
                          viewBox="0 0 24 24"
                          fill="currentColor"
                        >
                          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 3.75a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm-4.58 7.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm9.16 0a2.5 2.5 0 110 5 2.5 2.5 0 010-5z" />
                        </svg>
                      )}
                    </button>
                    <button
                      onClick={() => handleOpenFilterModal(thread.from)}
                      className="hidden sm:flex p-1.5 sm:p-2 bg-purple-600 text-white hover:bg-purple-700 rounded-lg transition-all shadow-sm btn-action items-center justify-center"
                      title="Create filter"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        strokeWidth={2.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
                        />
                      </svg>
                    </button>
                    <a
                      href={buildGmailThreadUrl(thread.threadId, userEmail)}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="hidden sm:flex p-1.5 sm:p-2 bg-blue-600 text-white hover:bg-blue-700 rounded-lg transition-all shadow-sm btn-action items-center justify-center"
                      title="Open in Gmail (r)"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        strokeWidth={2.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                        />
                      </svg>
                    </a>
                    <button
                      onClick={() => handleArchiveThread(thread.threadId)}
                      disabled={isArchiving}
                      className="hidden sm:flex p-1.5 sm:p-2 bg-green-600 text-white hover:bg-green-700 rounded-lg transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed btn-action items-center justify-center"
                      title="Archive"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        strokeWidth={2.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M5 13l4 4L19 7"
                        />
                      </svg>
                    </button>
                      </div>
                    </div>
                    <div
                      className="cursor-pointer"
                      onClick={() => toggleThread(thread.threadId)}
                    >
                      <p className="text-sm text-slate-600 line-clamp-2 leading-relaxed">
                        {thread.snippet}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
              {isExpanded && (
                <div className="bg-slate-50 px-3 sm:px-4 py-3 border-t border-slate-200">
                  {loadingThreads.has(thread.threadId) ? (
                    <div className="flex items-center gap-2 text-sm text-slate-700 font-semibold">
                      <div className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-solid border-blue-600 border-r-transparent"></div>
                      <span>Loading messages...</span>
                    </div>
                  ) : threadMessages[thread.threadId] ? (
                    <div className="space-y-3">
                      {threadMessages[thread.threadId].map((message) => (
                        <EmailMessage
                          key={message.id}
                          id={message.id}
                          from={message.from}
                          to={message.to}
                          date={message.date}
                          subject={message.subject}
                          bodyHtml={message.bodyHtml}
                          bodyText={message.bodyText}
                          onArchive={(emailId) => handleArchiveMessage(emailId, thread.threadId)}
                          isArchiving={archivingIds.has(message.id)}
                          showArchiveButton={threadMessages[thread.threadId].length > 1}
                          archivedAt={message.archivedAt}
                          readerConnected={readerConnected}
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-slate-600 italic">No messages found</p>
                  )}
                </div>
              )}
            </div>
          );
          })}
        </div>
        {hasMore && (
          <div className="p-3 sm:p-4 border-t border-slate-200 bg-slate-50">
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="w-full py-2.5 px-4 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed btn-action font-semibold text-sm"
            >
              {loadingMore ? "Loading..." : "Load More"}
            </button>
          </div>
        )}
      </div>
      <FilterModal
        isOpen={filterModalOpen}
        onClose={() => setFilterModalOpen(false)}
        senderEmail={selectedSender?.email || ""}
        senderName={selectedSender?.name || ""}
        onConfirm={handleCreateFilter}
      />
      <CreateAsanaTaskModal
        isOpen={asanaModalOpen}
        onClose={() => setAsanaModalOpen(false)}
        emailSubject={selectedEmailForTask?.subject || ""}
        emailFrom={selectedEmailForTask?.from || ""}
        emailSnippet={selectedEmailForTask?.snippet || ""}
        emailId={selectedEmailForTask?.id || ""}
      />
      <CreateTodoistTaskModal
        isOpen={todoistModalOpen}
        onClose={() => setTodoistModalOpen(false)}
        emailSubject={selectedEmailForTask?.subject || ""}
        emailFrom={selectedEmailForTask?.from || ""}
        emailSnippet={selectedEmailForTask?.snippet || ""}
        emailId={selectedEmailForTask?.id || ""}
      />
      <CreateCrewTaskModal
        isOpen={crewModalOpen}
        onClose={() => setCrewModalOpen(false)}
        emailSubject={selectedEmailForTask?.subject || ""}
        emailFrom={selectedEmailForTask?.from || ""}
        emailSnippet={selectedEmailForTask?.snippet || ""}
        emailId={selectedEmailForTask?.id || ""}
      />
      <KeyboardShortcutsModal
        isOpen={shortcutsModalOpen}
        onClose={() => setShortcutsModalOpen(false)}
      />
    </>
  );
}

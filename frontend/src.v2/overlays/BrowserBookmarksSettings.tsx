import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, Download, ExternalLink, Plus, Search, Trash2, Upload } from "../lib/icons";
import { useI18n } from "../i18n";
import { openWebInBrowser } from "../chat/openWebInBrowser";
import {
  addDesktopBrowserBookmark,
  BROWSER_BOOKMARKS_UPDATED_EVENT,
  clearDesktopBrowserBookmarks,
  hasDesktopBookmarkStore,
  importDesktopBrowserBookmarks,
  loadBrowserBookmarks,
  normalizeBookmarkUrl,
  notifyBrowserBookmarksUpdated,
  removeDesktopBrowserBookmarks,
  saveBrowserBookmarks,
  subscribeDesktopBrowserBookmarksChanged,
  syncDesktopBrowserBookmarks,
  updateDesktopBrowserBookmark,
  type BrowserBookmark,
} from "../panels/browserBookmarks";
import { pushToast } from "./ToastContainer";

export function BrowserBookmarksSettings({
  active = true,
  onBack,
}: {
  active?: boolean;
  onBack?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBrowserBookmarks());
  const [query, setQuery] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newFolder, setNewFolder] = useState("");
  const [formError, setFormError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editUrl, setEditUrl] = useState("");
  const [editFolder, setEditFolder] = useState("");
  const importInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!active) return;
    let mounted = true;
    void syncDesktopBrowserBookmarks().then((synced) => {
      if (mounted) setBookmarks(synced);
    });
    const onUpdated = () => setBookmarks(loadBrowserBookmarks());
    const offDesktopChanged = subscribeDesktopBrowserBookmarksChanged((next) => {
      if (mounted) setBookmarks(next);
    });
    window.addEventListener(BROWSER_BOOKMARKS_UPDATED_EVENT, onUpdated);
    return () => {
      mounted = false;
      offDesktopChanged();
      window.removeEventListener(BROWSER_BOOKMARKS_UPDATED_EVENT, onUpdated);
    };
  }, [active]);

  const filteredBookmarks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bookmarks;
    return bookmarks.filter((entry) =>
      `${entry.title} ${entry.url} ${entry.folder ?? ""}`.toLowerCase().includes(q),
    );
  }, [bookmarks, query]);

  const persistBookmarks = (next: BrowserBookmark[]) => {
    setBookmarks(next);
    saveBrowserBookmarks(next);
    notifyBrowserBookmarksUpdated();
  };

  const handleAddBookmark = async () => {
    const normalized = normalizeBookmarkUrl(newUrl);
    if (!normalized) {
      setFormError(isEn ? "Enter a valid http:// or https:// URL." : "请输入有效的 http:// 或 https:// 网址。");
      return;
    }
    setFormError("");
    const title = newTitle.trim() || normalized;
    const folder = newFolder.trim() || undefined;
    const desktopCreated = await addDesktopBrowserBookmark({ url: normalized, title, folder });
    const entry: BrowserBookmark = desktopCreated ?? {
      id: `bm:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      url: normalized,
      title,
      createdAt: Date.now(),
      ...(folder ? { folder } : {}),
    };
    const next = [entry, ...bookmarks.filter((item) => normalizeBookmarkUrl(item.url) !== normalized)];
    persistBookmarks(next);
    setNewTitle("");
    setNewUrl("");
    setNewFolder("");
    pushToast(isEn ? "Bookmark saved" : "已保存书签", "success", 1800);
  };

  const handleDeleteBookmark = async (id: string) => {
    await removeDesktopBrowserBookmarks([id]);
    persistBookmarks(bookmarks.filter((item) => item.id !== id));
    if (editingId === id) setEditingId(null);
  };

  const handleSaveEdit = async () => {
    if (!editingId) return;
    const normalized = normalizeBookmarkUrl(editUrl);
    if (!normalized) {
      setFormError(isEn ? "Enter a valid http:// or https:// URL." : "请输入有效的 http:// 或 https:// 网址。");
      return;
    }
    setFormError("");
    const nextTitle = editTitle.trim() || normalized;
    const nextFolder = editFolder.trim();
    let updatedDesktop: BrowserBookmark | null = null;
    if (hasDesktopBookmarkStore()) {
      try {
        updatedDesktop = await updateDesktopBrowserBookmark(editingId, {
          title: nextTitle,
          url: normalized,
          folder: nextFolder,
        });
        if (!updatedDesktop) {
          throw new Error(isEn ? "Bookmark could not be updated in desktop storage." : "无法在桌面存储中更新书签。");
        }
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : String(reason);
        setFormError(message);
        pushToast(message, "error");
        return;
      }
    }
    const next = bookmarks.map((item) =>
      item.id === editingId
        ? (updatedDesktop ?? {
          ...item,
          title: nextTitle,
          url: normalized,
          folder: nextFolder || undefined,
        })
        : item,
    );
    persistBookmarks(next);
    setEditingId(null);
    pushToast(isEn ? "Bookmark updated" : "书签已更新", "success", 1800);
  };

  const handleClearAllBookmarks = async () => {
    if (bookmarks.length === 0) return;
    if (hasDesktopBookmarkStore()) {
      const cleared = await clearDesktopBrowserBookmarks();
      if (!cleared) {
        pushToast(isEn ? "Failed to clear bookmarks" : "无法清空书签", "error");
        return;
      }
    }
    persistBookmarks([]);
    setEditingId(null);
    pushToast(isEn ? "All bookmarks cleared" : "已清空所有书签", "success", 1800);
  };

  const handleExportJson = () => {
    const payload = JSON.stringify(bookmarks, null, 2);
    try {
      const blob = new Blob([payload], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "minicode-browser-bookmarks.json";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushToast(isEn ? `Exported ${bookmarks.length} bookmark(s)` : `已导出 ${bookmarks.length} 条书签`, "success", 2000);
    } catch {
      pushToast(isEn ? "Export unavailable in this environment" : "当前环境无法触发文件下载", "error");
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) throw new Error("Invalid bookmark JSON");
      const candidates: Array<{ title: string; url: string; folder?: string; createdAt: number }> = [];
      for (const raw of parsed) {
        if (!raw || typeof raw !== "object") continue;
        const record = raw as Record<string, unknown>;
        const url = normalizeBookmarkUrl(String(record.url ?? ""));
        if (!url) continue;
        const title = typeof record.title === "string" && record.title.trim() ? record.title.trim() : url;
        const folder = typeof record.folder === "string" && record.folder.trim() ? record.folder.trim() : undefined;
        candidates.push({
          url,
          title,
          createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
          ...(folder ? { folder } : {}),
        });
      }
      if (hasDesktopBookmarkStore()) {
        const result = await importDesktopBrowserBookmarks(candidates, { source: "imported" });
        if (!result) {
          throw new Error(isEn ? "Desktop bookmark import is unavailable." : "桌面书签导入不可用。");
        }
        persistBookmarks(result.bookmarks);
        pushToast(
          isEn ? `Imported ${result.imported} bookmark(s)` : `已导入 ${result.imported} 条书签`,
          "success",
          2200,
        );
        return;
      }
      const merged = [...bookmarks];
      const existingKeys = new Set(merged.map((b) => `${(b.folder || "").trim().toLowerCase()}\0${normalizeBookmarkUrl(b.url)}`));
      let addedCount = 0;
      for (const candidate of candidates) {
        const key = `${(candidate.folder || "").trim().toLowerCase()}\0${candidate.url}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        merged.unshift({
          id: `bm:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          url: candidate.url,
          title: candidate.title,
          createdAt: candidate.createdAt,
          ...(candidate.folder ? { folder: candidate.folder } : {}),
        });
        addedCount += 1;
      }
      persistBookmarks(merged);
      pushToast(
        isEn ? `Imported ${addedCount} bookmark(s)` : `已导入 ${addedCount} 条书签`,
        "success",
        2200,
      );
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };

  return (
    <div data-testid="browser-bookmarks-settings" data-browser-subpage="true">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {onBack && (
            <button type="button" className="settings-action-button" data-testid="bookmarks-back" onClick={onBack}>
              <ChevronLeft size={14} /> {isEn ? "Browser" : "返回浏览器设置"}
            </button>
          )}
          <h3 className="settings-group-title" style={{ margin: 0 }}>
            {isEn ? `Bookmarks (${bookmarks.length})` : `书签管理（${bookmarks.length}）`}
          </h3>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleImportFile(file);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            className="settings-action-button"
            data-testid="bookmarks-import-btn"
            onClick={() => importInputRef.current?.click()}
          >
            <Upload size={13} /> {isEn ? "Import JSON" : "导入 JSON"}
          </button>
          <button
            type="button"
            className="settings-action-button"
            data-testid="bookmarks-export-btn"
            disabled={bookmarks.length === 0}
            onClick={handleExportJson}
          >
            <Download size={13} /> {isEn ? "Export JSON" : "导出 JSON"}
          </button>
          <button
            type="button"
            className="settings-action-button"
            data-testid="bookmarks-clear-btn"
            disabled={bookmarks.length === 0}
            onClick={() => void handleClearAllBookmarks()}
          >
            <Trash2 size={13} /> {isEn ? "Clear all" : "清空全部"}
          </button>
        </div>
      </div>

      <section className="settings-group">
        <div className="settings-card" style={{ padding: 14, display: "grid", gap: 10 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1.4fr 0.8fr auto", gap: 8, alignItems: "center" }}>
            <input
              type="text"
              aria-label={isEn ? "Bookmark title" : "书签标题"}
              placeholder={isEn ? "Title" : "标题"}
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
            />
            <input
              type="url"
              aria-label={isEn ? "Bookmark URL" : "书签网址"}
              placeholder="https://example.com"
              value={newUrl}
              onChange={(event) => setNewUrl(event.target.value)}
            />
            <input
              type="text"
              aria-label={isEn ? "Bookmark folder" : "书签文件夹"}
              placeholder={isEn ? "Folder (optional)" : "文件夹（可选）"}
              value={newFolder}
              onChange={(event) => setNewFolder(event.target.value)}
            />
            <button
              type="button"
              className="settings-action-button"
              data-testid="bookmarks-add-submit"
              onClick={() => void handleAddBookmark()}
            >
              <Plus size={14} /> {isEn ? "Add" : "添加"}
            </button>
          </div>
          {formError && <div role="alert" style={{ fontSize: 12, color: "var(--text-danger, #ef4444)" }}>{formError}</div>}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Search size={14} />
            <input
              type="search"
              style={{ flex: 1 }}
              aria-label={isEn ? "Search bookmarks" : "搜索书签"}
              placeholder={isEn ? "Search bookmarks by title, URL, or folder…" : "按标题、网址或文件夹搜索书签…"}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-card">
          {filteredBookmarks.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-description">
                {query.trim()
                  ? (isEn ? "No matching bookmarks." : "没有匹配的书签。")
                  : (isEn ? "No bookmarks saved yet." : "还没有保存任何书签。")}
              </div>
            </div>
          ) : (
            filteredBookmarks.map((bookmark) => (
              <div className="settings-row" key={bookmark.id} data-bookmark-id={bookmark.id}>
                {editingId === bookmark.id ? (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1.4fr 0.8fr auto auto", gap: 8, width: "100%", alignItems: "center" }}>
                    <input
                      type="text"
                      aria-label={isEn ? "Edit bookmark title" : "编辑书签标题"}
                      value={editTitle}
                      onChange={(event) => setEditTitle(event.target.value)}
                    />
                    <input
                      type="url"
                      aria-label={isEn ? "Edit bookmark URL" : "编辑书签网址"}
                      value={editUrl}
                      onChange={(event) => setEditUrl(event.target.value)}
                    />
                    <input
                      type="text"
                      aria-label={isEn ? "Edit bookmark folder" : "编辑书签文件夹"}
                      value={editFolder}
                      onChange={(event) => setEditFolder(event.target.value)}
                    />
                    <button type="button" className="settings-action-button" onClick={() => void handleSaveEdit()}>
                      <Check size={13} /> {isEn ? "Save" : "保存"}
                    </button>
                    <button type="button" className="settings-text-button" onClick={() => setEditingId(null)}>
                      {isEn ? "Cancel" : "取消"}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="settings-row-copy">
                      <div className="settings-row-title">
                        {bookmark.title}
                        {bookmark.folder ? ` · ${bookmark.folder}` : ""}
                      </div>
                      <div className="settings-row-description" style={{ wordBreak: "break-all" }}>
                        {bookmark.url}
                      </div>
                    </div>
                    <div className="settings-row-control" style={{ display: "inline-flex", gap: 6 }}>
                      <button
                        type="button"
                        className="settings-action-button"
                        onClick={() => openWebInBrowser(bookmark.url, { disposition: "new-tab" })}
                      >
                        <ExternalLink size={13} /> {isEn ? "Open" : "打开"}
                      </button>
                      <button
                        type="button"
                        className="settings-action-button"
                        onClick={() => {
                          setEditingId(bookmark.id);
                          setEditTitle(bookmark.title);
                          setEditUrl(bookmark.url);
                          setEditFolder(bookmark.folder ?? "");
                        }}
                      >
                        {isEn ? "Edit" : "编辑"}
                      </button>
                      <button
                        type="button"
                        className="settings-icon-button"
                        aria-label={isEn ? `Delete ${bookmark.title}` : `删除 ${bookmark.title}`}
                        onClick={() => void handleDeleteBookmark(bookmark.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

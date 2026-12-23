import React, { useImperativeHandle, useRef, useState } from 'react';
import { HiveEntry } from '../types';

export interface DataManagerHandle {
  exportJSON: () => void;
  exportCSV: () => void;
}

interface DataManagerProps {
  entries: HiveEntry[];
  onImport: (entries: HiveEntry[]) => number;
  onClear: () => void;
}

type StatusTone = 'success' | 'warning' | 'error';

interface StatusMessage {
  tone: StatusTone;
  title: string;
  detail?: string;
}

interface PendingImport {
  entries: HiveEntry[];
  newCount: number;
  duplicateCount: number;
  sourceLabel: string;
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

const getBackupFilename = () => `hivetracker-backup-${new Date().toISOString().split('T')[0]}.json`;
const getCsvFilename = () => `hive-log-report-${new Date().toISOString().split('T')[0]}.csv`;

const serializeEntries = (entries: HiveEntry[]): string => {
  const compact = JSON.stringify(entries);
  if (compact.length > 500_000) return compact;
  return JSON.stringify(entries, null, 2);
};

const triggerBlobDownload = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 15_000);
};

const copyTextSafely = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea copy fallback
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
};

const parseBackupEntries = (raw: string): HiveEntry[] => {
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)
      ? parsed.entries
      : null;

  if (!list) {
    throw new Error('This file does not look like a HiveTracker backup (expected a list of entries).');
  }

  const normalized: HiveEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawEntry = item as Partial<HiveEntry>;
    const timestamp =
      typeof rawEntry.timestamp === 'string' && !Number.isNaN(new Date(rawEntry.timestamp).getTime())
        ? rawEntry.timestamp
        : null;
    if (!timestamp) continue;

    normalized.push({
      id: typeof rawEntry.id === 'string' && rawEntry.id.trim() ? rawEntry.id : crypto.randomUUID(),
      timestamp,
      severity: typeof rawEntry.severity === 'number' ? rawEntry.severity : Number(rawEntry.severity) || 5,
      location: Array.isArray(rawEntry.location) ? rawEntry.location.map(String) : [],
      triggers: typeof rawEntry.triggers === 'string' ? rawEntry.triggers : '',
      notes: typeof rawEntry.notes === 'string' ? rawEntry.notes : undefined,
      images: Array.isArray(rawEntry.images)
        ? rawEntry.images.filter((img): img is string => typeof img === 'string')
        : undefined,
      weather: rawEntry.weather && typeof rawEntry.weather === 'object' ? rawEntry.weather : undefined,
    });
  }

  if (list.length > 0 && normalized.length === 0) {
    throw new Error('No valid hive log entries were found in that backup.');
  }

  return normalized;
};

const DataManager = React.forwardRef<DataManagerHandle, DataManagerProps>(
  ({ entries, onImport, onClear }, ref) => {
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [status, setStatus] = useState<StatusMessage | null>(null);
    const [backupSnapshot, setBackupSnapshot] = useState<{ json: string; filename: string; blob: Blob } | null>(null);
    const [showBackupText, setShowBackupText] = useState(false);
    const [copiedBackup, setCopiedBackup] = useState(false);
    const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
    const [showPasteImport, setShowPasteImport] = useState(false);
    const [pasteText, setPasteText] = useState('');
    const [confirmClear, setConfirmClear] = useState(false);

    const canShareFile =
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      typeof File !== 'undefined';

    const handleExportJSON = () => {
      setConfirmClear(false);
      setPendingImport(null);
      setCopiedBackup(false);

      if (entries.length === 0) {
        setBackupSnapshot(null);
        setShowBackupText(false);
        setStatus({
          tone: 'warning',
          title: 'No logs to back up yet',
          detail: 'Add at least one breakout entry first, then try creating a backup again.',
        });
        return;
      }

      try {
        const json = serializeEntries(entries);
        const filename = getBackupFilename();
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        setBackupSnapshot({ json, filename, blob });
        triggerBlobDownload(blob, filename);
        setStatus({
          tone: 'success',
          title: `Backup ready (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}, ${formatBytes(blob.size)})`,
          detail: `Started download for ${filename}. If your browser blocked the download, use Copy Backup, Share File, or View Backup Text below.`,
        });
      } catch (err) {
        console.error('Backup export failed', err);
        setStatus({
          tone: 'error',
          title: 'Could not create backup file',
          detail: err instanceof Error ? err.message : 'An unexpected error occurred while building the backup.',
        });
      }
    };

    const handleExportCSV = () => {
      setConfirmClear(false);
      setPendingImport(null);

      if (entries.length === 0) {
        setStatus({
          tone: 'warning',
          title: 'No logs to export yet',
          detail: 'Add at least one breakout entry before exporting an Excel (.csv) report.',
        });
        return;
      }

      try {
        const headers = ['Date', 'Time', 'Severity (1-10)', 'Affected Areas', 'Triggers', 'Temp (C)', 'Humidity (%)', 'Pollen Level', 'Notes'];
        const rows = entries.map(entry => {
          const dateObj = new Date(entry.timestamp);
          const date = dateObj.toLocaleDateString();
          const time = dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const areas = (entry.location || []).join('; ').replace(/"/g, '""');
          const triggers = `"${(entry.triggers || '').replace(/"/g, '""')}"`;
          const temp = entry.weather?.temp ?? '-';
          const humidity = entry.weather?.humidity ?? '-';
          const pollen = entry.weather?.pollenLevel ?? 'N/A';
          const notes = `"${(entry.notes || '').replace(/"/g, '""')}"`;
          return [date, time, entry.severity, `"${areas}"`, triggers, temp, humidity, pollen, notes].join(',');
        });
        const csvContent = [headers.join(','), ...rows].join('\n');
        const blob = new Blob(['\ufeff', csvContent], { type: 'text/csv;charset=utf-8;' });
        const filename = getCsvFilename();
        triggerBlobDownload(blob, filename);
        setStatus({
          tone: 'success',
          title: `Excel report ready (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'})`,
          detail: `Started download for ${filename}.`,
        });
      } catch (err) {
        console.error('CSV export failed', err);
        setStatus({
          tone: 'error',
          title: 'Could not create Excel report',
          detail: err instanceof Error ? err.message : 'An unexpected error occurred while creating the CSV file.',
        });
      }
    };

    useImperativeHandle(ref, () => ({
      exportJSON: handleExportJSON,
      exportCSV: handleExportCSV,
    }));

    const handleDownloadAgain = () => {
      if (!backupSnapshot) return;
      try {
        triggerBlobDownload(backupSnapshot.blob, backupSnapshot.filename);
      } catch (err) {
        setStatus({
          tone: 'error',
          title: 'Download could not be triggered',
          detail: err instanceof Error ? err.message : 'Try Copy Backup or View Backup Text instead.',
        });
      }
    };

    const handleShareBackup = async () => {
      if (!backupSnapshot) return;
      try {
        const file = new File([backupSnapshot.blob], backupSnapshot.filename, { type: 'application/json' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: 'I Am Itchy Backup',
          });
          setStatus({
            tone: 'success',
            title: 'Backup shared',
            detail: `Shared ${backupSnapshot.filename} (${formatBytes(backupSnapshot.blob.size)}).`,
          });
          return;
        }
        await navigator.share({
          title: 'I Am Itchy Backup',
          text: backupSnapshot.json,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        setStatus({
          tone: 'warning',
          title: 'File sharing is unavailable here',
          detail: 'Use Copy Backup or View Backup Text to save your backup manually.',
        });
      }
    };

    const handleCopyBackup = async () => {
      if (!backupSnapshot) return;
      const ok = await copyTextSafely(backupSnapshot.json);
      if (ok) {
        setCopiedBackup(true);
        window.setTimeout(() => setCopiedBackup(false), 3000);
      } else {
        setShowBackupText(true);
        setStatus({
          tone: 'warning',
          title: 'Automatic copy was blocked',
          detail: 'Select the text in the backup box below and copy it manually.',
        });
      }
    };

    const stageImportFromRaw = (raw: string, sourceLabel: string) => {
      setConfirmClear(false);
      try {
        const parsedEntries = parseBackupEntries(raw);
        const existingIds = new Set(entries.map(e => e.id));
        const newCount = parsedEntries.filter(e => !existingIds.has(e.id)).length;
        const duplicateCount = parsedEntries.length - newCount;
        setPendingImport({ entries: parsedEntries, newCount, duplicateCount, sourceLabel });
        setStatus(null);
      } catch (err) {
        setPendingImport(null);
        setStatus({
          tone: 'error',
          title: 'Invalid backup data',
          detail: err instanceof Error ? err.message : 'Please choose a valid .json backup file exported from this app.',
        });
      }
    };

    const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        const content = typeof e.target?.result === 'string' ? e.target.result : '';
        stageImportFromRaw(content, file.name);
      };
      reader.onerror = () => {
        setStatus({
          tone: 'error',
          title: 'Could not read file',
          detail: 'Please try selecting the backup file again.',
        });
      };
      reader.readAsText(file);
      if (fileInputRef.current) fileInputRef.current.value = '';
    };

    const confirmPendingImport = () => {
      if (!pendingImport) return;
      const addedCount = onImport(pendingImport.entries);
      const skipped = pendingImport.entries.length - addedCount;
      setPendingImport(null);
      setShowPasteImport(false);
      setPasteText('');
      setStatus({
        tone: 'success',
        title: `Imported ${addedCount} new ${addedCount === 1 ? 'log' : 'logs'}`,
        detail: skipped > 0 ? `${skipped} duplicate ${skipped === 1 ? 'entry was' : 'entries were'} already on this device.` : 'Your history is now up to date.',
      });
    };

    const handlePasteSubmit = () => {
      if (!pasteText.trim()) {
        setStatus({
          tone: 'warning',
          title: 'Paste your backup text first',
          detail: 'Paste the JSON backup contents into the box before restoring.',
        });
        return;
      }
      stageImportFromRaw(pasteText, 'pasted backup');
    };

    const handleConfirmClear = () => {
      onClear();
      setConfirmClear(false);
      setBackupSnapshot(null);
      setShowBackupText(false);
      setPendingImport(null);
      setStatus({
        tone: 'success',
        title: 'All logs cleared from this device',
      });
    };

    const toneClasses: Record<StatusTone, string> = {
      success: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900 text-emerald-900 dark:text-emerald-200',
      warning: 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-900 dark:text-amber-200',
      error: 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-900 text-rose-900 dark:text-rose-200',
    };

    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm mb-8 transition-colors">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h3 className="text-lg font-bold text-slate-800 dark:text-white">Data Management</h3>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Export reports for doctors or back up your {entries.length} saved {entries.length === 1 ? 'log' : 'logs'} locally.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowPasteImport(prev => !prev);
                setPendingImport(null);
                setConfirmClear(false);
              }}
              className="self-start sm:self-auto text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white underline underline-offset-4 transition-colors"
            >
              {showPasteImport ? 'Hide Paste Restore' : 'Paste Backup Instead'}
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={handleExportCSV}
              className="flex items-center justify-center space-x-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 px-4 rounded-xl transition-all shadow-md active:scale-95"
            >
              <span>Excel Export</span>
            </button>
            <button
              type="button"
              onClick={handleExportJSON}
              className="flex items-center justify-center space-x-2 bg-slate-800 dark:bg-slate-700 hover:bg-slate-700 dark:hover:bg-slate-600 text-white font-bold py-3 px-4 rounded-xl transition-all shadow-md active:scale-95"
            >
              <span>App Backup</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center space-x-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-bold py-3 px-4 rounded-xl transition-all active:scale-95"
            >
              <span>Import Logs</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmClear(true);
                setPendingImport(null);
                setStatus(null);
              }}
              className="flex items-center justify-center space-x-2 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/30 font-bold py-3 px-4 rounded-xl transition-all"
            >
              <span>Clear Device</span>
            </button>
          </div>

          {status && (
            <div className={`border rounded-xl p-4 text-sm space-y-3 ${toneClasses[status.tone]}`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-bold">{status.title}</p>
                  {status.detail && <p className="text-xs opacity-90 mt-1 leading-relaxed">{status.detail}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => setStatus(null)}
                  className="text-xs font-bold opacity-70 hover:opacity-100 shrink-0"
                  aria-label="Dismiss message"
                >
                  Dismiss
                </button>
              </div>

              {backupSnapshot && status.tone === 'success' && status.title.startsWith('Backup ready') && (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadAgain}
                      className="text-xs font-bold px-3 py-2 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-emerald-300 dark:border-emerald-800 hover:bg-white dark:hover:bg-slate-900 transition-colors"
                    >
                      Download Again
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyBackup}
                      className="text-xs font-bold px-3 py-2 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-emerald-300 dark:border-emerald-800 hover:bg-white dark:hover:bg-slate-900 transition-colors"
                    >
                      {copiedBackup ? 'Copied Backup!' : 'Copy Backup'}
                    </button>
                    {canShareFile && (
                      <button
                        type="button"
                        onClick={handleShareBackup}
                        className="text-xs font-bold px-3 py-2 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-emerald-300 dark:border-emerald-800 hover:bg-white dark:hover:bg-slate-900 transition-colors"
                      >
                        Share / Save File
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowBackupText(prev => !prev)}
                      className="text-xs font-bold px-3 py-2 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-emerald-300 dark:border-emerald-800 hover:bg-white dark:hover:bg-slate-900 transition-colors"
                    >
                      {showBackupText ? 'Hide Backup Text' : 'View Backup Text'}
                    </button>
                  </div>

                  {showBackupText && (
                    <textarea
                      readOnly
                      value={backupSnapshot.json}
                      onFocus={(e) => e.currentTarget.select()}
                      rows={6}
                      className="w-full rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 font-mono text-[11px] p-3"
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {showPasteImport && (
            <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
              <p className="text-xs font-bold text-slate-700 dark:text-slate-200">
                Restore from pasted backup text
              </p>
              <textarea
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder='Paste your exported JSON backup here (starts with "[" or "{")...'
                rows={4}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 font-mono text-xs p-3"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handlePasteSubmit}
                  className="bg-slate-800 dark:bg-slate-700 hover:bg-slate-700 text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                >
                  Check Backup
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowPasteImport(false);
                    setPasteText('');
                  }}
                  className="text-xs font-bold text-slate-500 hover:text-slate-800 dark:hover:text-white px-3 py-2"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {pendingImport && (
            <div className="bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-sm text-indigo-950 dark:text-indigo-100">
                <p className="font-bold">Ready to import from {pendingImport.sourceLabel}</p>
                <p className="text-xs opacity-85 mt-0.5">
                  Found {pendingImport.entries.length} valid {pendingImport.entries.length === 1 ? 'entry' : 'entries'} ({pendingImport.newCount} new, {pendingImport.duplicateCount} already saved).
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={confirmPendingImport}
                  className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                >
                  Import {pendingImport.newCount > 0 ? `${pendingImport.newCount} New` : 'Now'}
                </button>
                <button
                  type="button"
                  onClick={() => setPendingImport(null)}
                  className="text-xs font-bold text-indigo-700 dark:text-indigo-300 hover:underline px-3 py-2"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {confirmClear && (
            <div className="bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-sm text-rose-950 dark:text-rose-100">
                <p className="font-bold">Clear all {entries.length} saved {entries.length === 1 ? 'log' : 'logs'} from this device?</p>
                <p className="text-xs opacity-85 mt-0.5">This cannot be undone unless you have a backup saved.</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleConfirmClear}
                  className="bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                >
                  Yes, Clear All
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="text-xs font-bold text-rose-700 dark:text-rose-300 hover:underline px-3 py-2"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileChange}
          accept=".json,application/json,text/json"
          className="hidden"
        />
      </div>
    );
  }
);

DataManager.displayName = 'DataManager';

export default DataManager;
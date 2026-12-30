import { Injectable, EventEmitter } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { SafeResourceUrl } from '@angular/platform-browser';

export interface Tab {
  id: string;
  name: string;
  icon: string;
  appId?: string;
  url?: SafeResourceUrl;
  content?: SafeResourceUrl;      // Content for internal viewers
  blobData?: string;              // Raw Base64/DataUri for saving later
  originalName?: string;          // Filename for saving
  isProtected?: boolean;          // If true, download as SSE
  showToolbar?: boolean;          // Controls visibility of PDF actions
  isSavedToHistory?: boolean;     // If true, hides history button
  zoomLevel?: number;             // Current zoom level for PDF (default 1.0)
  filePath?: string;              // Original file path (required for unlocking)
  isProxyRequired?: boolean;      // If true, proxy is required
  isExternal?: boolean;           // If true, external URL
  isLocked?: boolean;             // New: If true, show unlock UI
  hiddenContent?: string;         // New: Base64 of hidden content (Pages 2+)
  isExternalMode?: boolean;       // If true, use permissive iframe for external browsing
  mimeType?: string;              // Mime type for document viewer
  blobUrl?: string;               // New: URL object for cleaner memory management
  csvHeader?: string[];           // Header columns for CSV viewer
  csvRows?: string[][];           // Data rows for CSV viewer
  csvFilteredRows?: string[][];   // Search results for CSV viewer
  csvVisibleColumns?: string[];   // Visible columns for CSV viewer
  csvSearchCache?: string[];      // Pre-computed lowercase strings for search
  txtContent?: string;            // Text content for TXT viewer
  txtFilteredContent?: string;    // Search results for TXT viewer
  txtLines?: string[];            // Full array of lines for fast processing
  txtTotalLines?: number;         // Total exact lines count
  txtIsTruncated?: boolean;       // Flag if the view is truncated
  source?: string;              // Origin: 'GLOBAL', 'HISTORY', 'MANUALS'
  type?: 'iframe' | 'pdf-viewer' | 'file-viewer' | 'csv-viewer';
}

export interface BackgroundTask {
  id: string;
  appId?: string;
  title: string;
  status: 'pending' | 'running' | 'finalizado' | 'error';
  progress: number; // 0 to 100
  message?: string;
  payload?: any;
  timestamp: Date;
  logs?: string[];
  isExpanded?: boolean;
  type?: string;
}

@Injectable({
  providedIn: 'root'
})
export class AppStateService {
  // Estado de los Sidebars
  private leftSidebarOpenSubject = new BehaviorSubject<boolean>(true);
  leftSidebarOpen$ = this.leftSidebarOpenSubject.asObservable();

  private rightSidebarOpenSubject = new BehaviorSubject<boolean>(false);
  rightSidebarOpen$ = this.rightSidebarOpenSubject.asObservable();

  // Estado de los Tabs
  private activeTabIdSubject = new BehaviorSubject<string>('dashboard');
  activeTabId$ = this.activeTabIdSubject.asObservable();

  private lastDashboardSectionSubject = new BehaviorSubject<string>('dashboard');
  lastDashboardSection$ = this.lastDashboardSectionSubject.asObservable();

  private openTabsSubject = new BehaviorSubject<Tab[]>([]);
  openTabs$ = this.openTabsSubject.asObservable();

  // Estado Global de Carga
  private globalLoadingSubject = new BehaviorSubject<{ isLoading: boolean, message: string }>({ isLoading: false, message: '' });
  globalLoading$ = this.globalLoadingSubject.asObservable();

  // Tareas en segundo plano (WebSocket)
  private backgroundTasksSubject = new BehaviorSubject<BackgroundTask[]>([]);
  backgroundTasks$ = this.backgroundTasksSubject.asObservable();

  // Tareas HTTP (Descargas/Streaming)
  private httpTasksSubject = new BehaviorSubject<BackgroundTask[]>([]);
  httpTasks$ = this.httpTasksSubject.asObservable();

  // Visibilidad del Chat
  private chatVisibleSubject = new BehaviorSubject<boolean>(true);
  chatVisible$ = this.chatVisibleSubject.asObservable();

  // Estado de Carga del Visor Seguro (Global Blur)
  private viewerLoadingSubject = new BehaviorSubject<boolean>(false);
  viewerLoading$ = this.viewerLoadingSubject.asObservable();

  // Eventos
  public onConfigToggle = new EventEmitter<void>();
  public onNavigationRequest = new EventEmitter<string>();

  requestNavigation(tabId: string) {
    this.onNavigationRequest.emit(tabId);
  }

  setGlobalLoading(isLoading: boolean, message: string = 'Procesando...') {
    this.globalLoadingSubject.next({ isLoading, message });
  }

  setViewerLoading(isLoading: boolean) {
    this.viewerLoadingSubject.next(isLoading);
  }

  toggleLeftSidebar() {
    this.leftSidebarOpenSubject.next(!this.leftSidebarOpenSubject.value);
  }

  setLeftSidebar(isOpen: boolean) {
    if (this.leftSidebarOpenSubject.value !== isOpen) {
      this.leftSidebarOpenSubject.next(isOpen);
    }
  }

  toggleRightSidebar() {
    this.rightSidebarOpenSubject.next(!this.rightSidebarOpenSubject.value);
  }

  setActiveTab(id: string) {
    this.activeTabIdSubject.next(id);
    const staticPages = ['dashboard', 'connections', 'apps', 'keys', 'security', 'monitor', 'proyectos', 'secure-viewer'];

    if (staticPages.includes(id)) {
      this.lastDashboardSectionSubject.next(id);
      this.leftSidebarOpenSubject.next(true);
      this.rightSidebarOpenSubject.next(false);
    } else {
      this.leftSidebarOpenSubject.next(false);
    }
  }

  getLastDashboardSnapshot(): string {
    return this.lastDashboardSectionSubject.value;
  }

  addTab(tab: Tab) {
    const currentTabs = this.openTabsSubject.value;
    if (!currentTabs.find(t => t.id === tab.id)) {
      this.openTabsSubject.next([...currentTabs, tab]);
    }
    this.setActiveTab(tab.id);
  }

  getTabsSnapshot(): Tab[] {
    return this.openTabsSubject.value;
  }

  resolveAppId(idOrAppId?: string | number): string | undefined {
    if (idOrAppId === undefined || idOrAppId === null) return undefined;
    const currentTabs = this.openTabsSubject.value;
    const tab = currentTabs.find(t => 
      t.id.toString() === idOrAppId.toString() || 
      (t.appId && t.appId.toString() === idOrAppId.toString())
    );
    return tab?.appId || idOrAppId.toString();
  }

  closeTab(id: string) {
    const targetId = String(id);
    const currentTabs = this.openTabsSubject.value.filter(t => String(t.id) !== targetId);
    this.openTabsSubject.next(currentTabs);
    if (String(this.activeTabIdSubject.value) === targetId) {
      this.setActiveTab(this.getLastDashboardSnapshot());
    }
  }

  clearAllTabs() {
    this.openTabsSubject.next([]);
    this.setActiveTab('dashboard');
  }

  // Gestión de Tareas (WebSocket)
  addTask(task: BackgroundTask) {
    const current = this.backgroundTasksSubject.value;
    if (!current.find(t => t.id === task.id)) {
      const updated = [...current, { ...task, logs: task.logs || [], isExpanded: false }];
      this.backgroundTasksSubject.next(updated);
      this.updateChatVisibility(updated);
    }
  }

  updateTask(id: string, updates: Partial<BackgroundTask>) {
    const current = this.backgroundTasksSubject.value;
    const index = current.findIndex(t => t.id === id);
    if (index !== -1) {
      const updated = [...current];
      const prevTask = updated[index];
      let newLogs = prevTask.logs || [];

      if (updates.message && updates.message !== prevTask.message) {
        if (prevTask.message && updates.message.startsWith(prevTask.message)) {
          newLogs = [updates.message]; 
        } else {
          newLogs = [...newLogs, updates.message];
        }
      }

      updated[index] = { ...prevTask, ...updates, logs: newLogs };
      this.backgroundTasksSubject.next(updated);
      this.updateChatVisibility(updated);
    }
  }

  updateTaskStatusOnly(id: string, updates: Partial<BackgroundTask>) {
    const current = this.backgroundTasksSubject.value;
    const index = current.findIndex(t => t.id === id);
    if (index !== -1) {
      const updated = [...current];
      updated[index] = { ...updated[index], ...updates };
      this.backgroundTasksSubject.next(updated);
    }
  }

  addLogToTask(id: string, log: string) {
    const current = this.backgroundTasksSubject.value;
    const index = current.findIndex(t => t.id === id);
    if (index !== -1) {
      const updated = [...current];
      updated[index] = { 
        ...updated[index], 
        logs: [...(updated[index].logs || []), log] 
      };
      this.backgroundTasksSubject.next(updated);
    }
  }

  removeTask(id: string) {
    const updated = this.backgroundTasksSubject.value.filter(t => t.id !== id);
    this.backgroundTasksSubject.next(updated);
    this.updateChatVisibility(updated);
  }

  getTasksSnapshot(): BackgroundTask[] {
    return this.backgroundTasksSubject.value;
  }

  // Gestión de Tareas HTTP
  addHttpTask(task: BackgroundTask) {
    const current = this.httpTasksSubject.value;
    if (!current.find(t => t.id === task.id)) {
      const updated = [...current, { ...task, isExpanded: false }];
      this.httpTasksSubject.next(updated);
      this.updateChatVisibility(this.backgroundTasksSubject.value);
    }
  }

  updateHttpTask(id: string, updates: Partial<BackgroundTask>) {
    const current = this.httpTasksSubject.value;
    const index = current.findIndex(t => t.id === id);
    if (index !== -1) {
      const updated = [...current];
      updated[index] = { ...updated[index], ...updates };
      this.httpTasksSubject.next(updated);
    }
  }

  removeHttpTask(id: string) {
    const updated = this.httpTasksSubject.value.filter(t => t.id !== id);
    this.httpTasksSubject.next(updated);
    this.updateChatVisibility(this.backgroundTasksSubject.value);
  }

  private updateChatVisibility(tasks: BackgroundTask[]) {
    const httpTasks = this.httpTasksSubject.value || [];
    this.chatVisibleSubject.next(tasks.length === 0 && httpTasks.length === 0);
  }
}
import {
  Component,
  OnInit,
  OnDestroy,
  Input,
  Output,
  EventEmitter,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { DomSanitizer } from "@angular/platform-browser";
import { AppStateService } from "../../core/services/app-state.service";
import { SnapService } from "../../core/services/snap.service";
import { ProjectProfileService } from "../../core/services/project-profile.service";
import { Observable, Subscription } from "rxjs";
import { take } from "rxjs/operators";

@Component({
  selector: "app-sidebar",
  standalone: true,
  imports: [CommonModule],
  templateUrl: "./sidebar.component.html",
  styleUrls: ["./sidebar.component.css"],
})
export class SidebarComponent implements OnInit, OnDestroy {
  @Input() hasJwt: boolean = false;
  @Input() username: string = "";
  @Input() wsConnected: boolean = false;
  @Output() onLogout = new EventEmitter<void>();
  @Output() onNavigateRequest = new EventEmitter<string>();
  @Output() onLoginRequest = new EventEmitter<void>();   // Solicitar login JWT

  // Observables del estado global
  isOpen$: Observable<boolean>;
  activeTab$: Observable<string>;

  currentDateStr: string = "";
  currentTimeStr: string = "";
  private timerId: any;
  private profileSub?: Subscription;

  constructor(
    public appState: AppStateService,
    private sanitizer: DomSanitizer,
    private snapService: SnapService,
    private projectProfileService: ProjectProfileService
  ) {
    this.isOpen$ = this.appState.leftSidebarOpen$;
    this.activeTab$ = this.appState.activeTabId$;
  }

  get canAccessProjects(): boolean {
    if (!this.hasJwt) return false;
    return this.projectProfileService.evaluateCurrentJwt(this.username).allowed;
  }

  ngOnInit() {
    this.updateDateTime();
    this.timerId = setInterval(() => {
      this.updateDateTime();
    }, 1000);
    this.profileSub = this.projectProfileService.config$.subscribe(() => {
      this.activeTab$.pipe(take(1)).subscribe((tab) => {
        if (!this.canAccessProjects && tab === "proyectos") {
          this.appState.setActiveTab("dashboard");
        }
      });
    });
  }

  ngOnDestroy() {
    if (this.timerId) {
      clearInterval(this.timerId);
    }
    this.profileSub?.unsubscribe();
  }

  updateDateTime() {
    const now = new Date();
    const months = [
      "ENE",
      "FEB",
      "MAR",
      "ABR",
      "MAY",
      "JUN",
      "JUL",
      "AGO",
      "SEP",
      "OCT",
      "NOV",
      "DIC",
    ];

    const day = now.getDate().toString().padStart(2, "0");
    const month = months[now.getMonth()];
    const year = now.getFullYear().toString().slice(-2);
    this.currentDateStr = `${day}${month}${year}`;

    // Formato HH:mm:ss
    this.currentTimeStr = now.toLocaleTimeString("es-ES", { hour12: false });
  }

  switchToDashboard() {
    this.setActive("dashboard");
  }

  setActive(id: string) {
    const protectedRoutes = ['security', 'monitor', 'proyectos', 'secure-viewer'];
    if (protectedRoutes.includes(id) && !this.hasJwt) {
      // En lugar de ignorar, solicitar login
      this.onLoginRequest.emit();
      return;
    }

    if (id === 'proyectos' && !this.canAccessProjects) {
      this.snapService.show("No autorizado para acceder a Proyectos", undefined, "error", "fa-ban");
      return;
    }

    this.onNavigateRequest.emit(id);
  }

  toggleConfig() {
    this.appState.onConfigToggle.emit();
  }

  logout() {
    this.onLogout.emit();
  }

  openWikiHelp() {
    const url = this.sanitizer.bypassSecurityTrustResourceUrl(
      "https://code-epic.com/wiki",
    );
    this.appState.addTab({
      id: "wiki-help",
      name: "Ayuda Wiki",
      icon: "fas fa-book",
      // @ts-ignore
      url: url,
      type: "iframe",
      isProxyRequired: false,
      isExternal: true,
    });
  }
}

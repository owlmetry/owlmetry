"use client";

import { useEffect, useState } from "react";
import { useParams, usePathname, useRouter } from "next/navigation";
import useSWR from "swr";
import { Plus, Pencil, Trash2, ScrollText, Users, Plug, Star } from "lucide-react";
import Link from "next/link";
import { useBreadcrumbs } from "@/contexts/breadcrumb-context";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AnimatedPage } from "@/components/ui/animated-page";
import { DetailSkeleton } from "@/components/ui/skeletons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { CopyButton } from "@/components/copy-button";
import { RatingBadge } from "@/components/rating-badge";
import { RatingByCountryGrid } from "@/components/rating-by-country-grid";
import { api, ApiError } from "@/lib/api";
import { ProjectDot } from "@/lib/project-color";
import type { ProjectDetailResponse, AppResponse } from "@owlmetry/shared";
import { PROJECT_COLORS, isValidProjectColor } from "@owlmetry/shared/project-colors";

// Inline to avoid pulling node:crypto via the @owlmetry/shared barrel
const DEFAULT_RETENTION_DAYS_EVENTS = 120;
const DEFAULT_RETENTION_DAYS_METRICS = 365;
const DEFAULT_RETENTION_DAYS_FUNNELS = 365;

const PLATFORM_OPTIONS = [
  { value: "apple", label: "🍎 Apple", namePlaceholder: "My iOS App" },
  { value: "android", label: "🤖 Android", namePlaceholder: "My Android App" },
  { value: "web", label: "🌐 Web", namePlaceholder: "My Web App" },
  { value: "backend", label: "☁️ Backend", namePlaceholder: "My Backend" },
];

// A bundle ID cannot change after creation, and older web apps have reverse-DNS
// ones such as com.example.webapp. "Bundle ID" is true for every value, so doubtful
// ones get it. "app." and "dev." are missing on purpose: real hostnames start with them.
const REVERSE_DNS_PREFIX = /^(com|org|net|edu|gov|io|co)\./i;
const HOSTNAME = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/i;

function bundleIdLabel({ platform, bundle_id }: Pick<AppResponse, "platform" | "bundle_id">) {
  const isSiteHostname =
    platform === "web" && !!bundle_id && HOSTNAME.test(bundle_id) && !REVERSE_DNS_PREFIX.test(bundle_id);
  return isSiteHostname ? "Site hostname" : "Bundle ID";
}

export default function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { data: project, mutate } = useSWR<ProjectDetailResponse>(`/v1/projects/${id}`);

  useEffect(() => {
    if (project?.name) {
      setBreadcrumbs(
        [{ label: "Projects", href: "/dashboard/projects" }, { label: project.name }],
        pathname,
      );
    }
  }, [project?.name, pathname, setBreadcrumbs]);

  // Edit project
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editError, setEditError] = useState("");

  // Create app
  const [appDialogOpen, setAppDialogOpen] = useState(false);
  const [appName, setAppName] = useState("");
  const [appPlatform, setAppPlatform] = useState("apple");
  const [appBundleId, setAppBundleId] = useState("");
  const [appError, setAppError] = useState("");
  const [appLoading, setAppLoading] = useState(false);
  const [createdApp, setCreatedApp] = useState<AppResponse | null>(null);

  // Delete
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  if (!project) {
    return (
      <AnimatedPage className="space-y-6">
        <DetailSkeleton />
      </AnimatedPage>
    );
  }

  async function handleRename(e: React.FormEvent) {
    e.preventDefault();
    setEditError("");
    try {
      await api.patch(`/v1/projects/${id}`, { name: editName });
      setEditing(false);
      mutate();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : "Failed to rename");
    }
  }

  async function handleDelete() {
    if (!confirm("Delete this project and all its apps?")) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await api.delete(`/v1/projects/${id}`);
      router.push("/dashboard/projects");
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : "Failed to delete");
      setDeleting(false);
    }
  }

  async function handleCreateApp(e: React.FormEvent) {
    e.preventDefault();
    setAppError("");
    setAppLoading(true);

    try {
      const app = await api.post<AppResponse>("/v1/apps", {
        name: appName,
        platform: appPlatform,
        ...(appPlatform !== "backend" ? { bundle_id: appBundleId.trim() } : {}),
        project_id: id,
      });
      setCreatedApp(app);
      setAppName("");
      setAppBundleId("");
      setAppPlatform("apple");
      setAppDialogOpen(false);
      mutate();
    } catch (err) {
      setAppError(err instanceof ApiError ? err.message : "Failed to create app");
    } finally {
      setAppLoading(false);
    }
  }

  function resetAppDialog() {
    setAppName("");
    setAppBundleId("");
    setAppPlatform("apple");
    setAppError("");
  }

  return (
    <AnimatedPage className="space-y-6">
      <div className="flex items-center gap-4">
        {editing ? (
          <form onSubmit={handleRename} className="flex items-center gap-2">
            <Input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="w-64"
              autoFocus
            />
            <Button type="submit" size="sm">Save</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            {editError && <span className="text-sm text-destructive">{editError}</span>}
          </form>
        ) : (
          <div className="flex items-center gap-2">
            <ProjectDot color={project.color} size={12} />
            <h1 className="text-2xl font-semibold">{project.name}</h1>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => { setEditName(project.name); setEditing(true); }}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={handleDelete}
              disabled={deleting}
            >
              <Trash2 className="h-3.5 w-3.5 text-destructive" />
            </Button>
          </div>
        )}
      </div>

      {deleteError && <p className="text-sm text-destructive">{deleteError}</p>}

      <div className="flex items-center gap-4">
        <p className="text-sm text-muted-foreground">Slug: {project.slug}</p>
        <Link href={`/dashboard/events?project_id=${id}`}>
          <Button variant="outline" size="sm">
            <ScrollText className="h-3.5 w-3.5 mr-1.5" />
            View All Events
          </Button>
        </Link>
        <Link href={`/dashboard/integrations?project_id=${id}`}>
          <Button variant="outline" size="sm">
            <Plug className="h-3.5 w-3.5 mr-1.5" />
            View Integrations
          </Button>
        </Link>
      </div>

      <ColorSettings project={project} onSaved={mutate} />
      <RetentionSettings project={project} onSaved={mutate} />
      <IssueAlertSettings project={project} onSaved={mutate} />

      {createdApp?.client_secret && (
        <Card className="border-primary">
          <CardContent className="space-y-2 pt-6">
            <div className="flex items-center gap-3">
              <p className="text-sm">
                <span className="font-medium">New app client secret:</span>{" "}
                <code className="bg-muted px-1.5 py-0.5 text-xs">{createdApp.client_secret}</code>
              </p>
              <CopyButton text={createdApp.client_secret} />
              <Button variant="ghost" size="sm" onClick={() => setCreatedApp(null)}>
                Dismiss
              </Button>
            </div>
            {createdApp.platform === "web" && (
              <p className="text-sm text-muted-foreground">
                Next step:{" "}
                <Link href="/docs/sdks/browser/installation" className="underline">
                  install the Web SDK
                </Link>{" "}
                on your site.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <div className="flex items-center justify-between">
        <h2 className="text-lg font-medium">Apps</h2>
        <Dialog open={appDialogOpen} onOpenChange={(v) => { setAppDialogOpen(v); if (!v) resetAppDialog(); }}>
          <DialogTrigger asChild>
            <Button>
              <Plus className="h-4 w-4" />
              New App
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>New App</DialogTitle>
              <DialogDescription>
                Add an app to {project.name}.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleCreateApp} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="app-name">Name</Label>
                <Input
                  id="app-name"
                  placeholder={PLATFORM_OPTIONS.find((p) => p.value === appPlatform)?.namePlaceholder}
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  required
                  autoFocus
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="app-platform">Platform</Label>
                <select
                  id="app-platform"
                  value={appPlatform}
                  onChange={(e) => setAppPlatform(e.target.value)}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {PLATFORM_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              {appPlatform !== "backend" && (
                <div className="space-y-2">
                  <Label htmlFor="app-bundle-id">
                    {appPlatform === "web" ? "Bundle ID (site hostname)" : "Bundle ID"}
                  </Label>
                  <Input
                    id="app-bundle-id"
                    placeholder={appPlatform === "web" ? "app.example.com" : "com.example.myapp"}
                    value={appBundleId}
                    onChange={(e) => setAppBundleId(e.target.value)}
                    aria-describedby={appPlatform === "web" ? "app-bundle-id-help" : undefined}
                    required
                  />
                  {appPlatform === "web" && (
                    <p id="app-bundle-id-help" className="text-xs text-muted-foreground">
                      Use the same value as <code>bundleId</code> in <code>Owl.configure()</code>. It must
                      match exactly and cannot be changed later.
                    </p>
                  )}
                </div>
              )}
              {appError && <p className="text-sm text-destructive">{appError}</p>}
              <DialogFooter>
                <Button type="submit" disabled={appLoading}>
                  {appLoading ? "Creating..." : "Create App"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      {project.apps.length === 0 ? (
        <p className="text-muted-foreground">No apps yet.</p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {project.apps.map((app) => (
            <AppCard key={app.id} app={app} projectColor={project.color} onChanged={mutate} />
          ))}
        </div>
      )}

    </AnimatedPage>
  );
}

function RetentionSettings({ project, onSaved }: { project: ProjectDetailResponse; onSaved: () => void }) {
  const [retentionEvents, setRetentionEvents] = useState(project.retention_days_events?.toString() ?? "");
  const [retentionMetrics, setRetentionMetrics] = useState(project.retention_days_metrics?.toString() ?? "");
  const [retentionFunnels, setRetentionFunnels] = useState(project.retention_days_funnels?.toString() ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    setRetentionEvents(project.retention_days_events?.toString() ?? "");
    setRetentionMetrics(project.retention_days_metrics?.toString() ?? "");
    setRetentionFunnels(project.retention_days_funnels?.toString() ?? "");
  }, [project.retention_days_events, project.retention_days_metrics, project.retention_days_funnels]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setSuccess(false);
    try {
      const body: Record<string, number | null> = {};
      const newEvents = retentionEvents ? parseInt(retentionEvents, 10) : null;
      const newMetrics = retentionMetrics ? parseInt(retentionMetrics, 10) : null;
      const newFunnels = retentionFunnels ? parseInt(retentionFunnels, 10) : null;
      if (newEvents !== project.retention_days_events) body.retention_days_events = newEvents;
      if (newMetrics !== project.retention_days_metrics) body.retention_days_metrics = newMetrics;
      if (newFunnels !== project.retention_days_funnels) body.retention_days_funnels = newFunnels;
      if (Object.keys(body).length === 0) { setSaving(false); setSuccess(true); setTimeout(() => setSuccess(false), 2000); return; }
      await api.patch(`/v1/projects/${project.id}`, body);
      setSuccess(true);
      onSaved();
      setTimeout(() => setSuccess(false), 2000);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Data Retention</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="retention-events">Events (days)</Label>
              <Input
                id="retention-events"
                type="number"
                min={1}
                max={3650}
                placeholder={`${DEFAULT_RETENTION_DAYS_EVENTS} (default)`}
                value={retentionEvents}
                onChange={(e) => setRetentionEvents(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="retention-metrics">Metrics (days)</Label>
              <Input
                id="retention-metrics"
                type="number"
                min={1}
                max={3650}
                placeholder={`${DEFAULT_RETENTION_DAYS_METRICS} (default)`}
                value={retentionMetrics}
                onChange={(e) => setRetentionMetrics(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="retention-funnels">Funnels (days)</Label>
              <Input
                id="retention-funnels"
                type="number"
                min={1}
                max={3650}
                placeholder={`${DEFAULT_RETENTION_DAYS_FUNNELS} (default)`}
                value={retentionFunnels}
                onChange={(e) => setRetentionFunnels(e.target.value)}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Clear a field to reset to the default. Data older than the retention period is permanently deleted daily.
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? "Saving..." : "Save Retention"}
            </Button>
            {success && <span className="text-sm text-green-600">Saved</span>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

const ALERT_FREQUENCY_OPTIONS = [
  { value: "none", label: "None" },
  { value: "hourly", label: "Hourly" },
  { value: "6_hourly", label: "Every 6 hours" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
];

function IssueAlertSettings({ project, onSaved }: { project: ProjectDetailResponse; onSaved: () => void }) {
  const [frequency, setFrequency] = useState<string>(project.effective_issue_alert_frequency ?? "daily");
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    setFrequency(project.effective_issue_alert_frequency ?? "daily");
  }, [project.effective_issue_alert_frequency]);

  async function handleSave() {
    if (frequency === project.effective_issue_alert_frequency) return;
    setSaving(true);
    try {
      await api.patch(`/v1/projects/${project.id}`, { issue_alert_frequency: frequency });
      setSuccess(true);
      setTimeout(() => setSuccess(false), 2000);
      onSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Issue Alert Frequency</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <Label htmlFor="alert-frequency" className="whitespace-nowrap">Digest frequency</Label>
          <select
            id="alert-frequency"
            className="flex h-9 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value)}
          >
            {ALERT_FREQUENCY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <Button size="sm" onClick={handleSave} disabled={saving || frequency === project.effective_issue_alert_frequency}>
            {saving ? "Saving..." : "Save"}
          </Button>
          {success && <span className="text-sm text-green-600">Saved</span>}
        </div>
        <p className="text-xs text-muted-foreground">
          Controls how often new or regressed issues batch into a notification for this project.
          Per-channel toggles (in-app, email, mobile push) live on your{" "}
          <Link href="/dashboard/profile/notifications" className="underline">
            notification preferences
          </Link>{" "}
          page.
        </p>
      </CardContent>
    </Card>
  );
}

function ColorSettings({ project, onSaved }: { project: ProjectDetailResponse; onSaved: () => void }) {
  const [color, setColor] = useState(project.color);
  const [customInput, setCustomInput] = useState(project.color);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    setColor(project.color);
    setCustomInput(project.color);
  }, [project.color]);

  async function save(next: string) {
    if (!isValidProjectColor(next)) {
      setError("Enter a valid #RRGGBB hex color");
      return;
    }
    if (next.toLowerCase() === project.color.toLowerCase()) return;
    setSaving(true);
    setError("");
    try {
      await api.patch(`/v1/projects/${project.id}`, { color: next });
      setColor(next);
      setCustomInput(next);
      setSuccess(true);
      setTimeout(() => setSuccess(false), 2000);
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Color</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {PROJECT_COLORS.map((c) => {
            const isActive = c.toLowerCase() === color.toLowerCase();
            return (
              <button
                key={c}
                type="button"
                aria-label={c}
                disabled={saving}
                onClick={() => save(c)}
                className={`h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 ${
                  isActive ? "border-foreground scale-110" : "border-transparent"
                }`}
                style={{ backgroundColor: c }}
              />
            );
          })}
        </div>
        <div className="flex items-center gap-3">
          <Label htmlFor="custom-color" className="whitespace-nowrap text-xs text-muted-foreground">
            Custom hex
          </Label>
          <Input
            id="custom-color"
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
            onBlur={() => save(customInput)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                save(customInput);
              }
            }}
            placeholder="#RRGGBB"
            className="h-8 w-32 font-mono text-xs"
            disabled={saving}
          />
          <ProjectDot color={color} size={20} />
          {success && <span className="text-xs text-green-600">Saved</span>}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}

function AppCard({ app, projectColor, onChanged }: { app: AppResponse; projectColor: string; onChanged: () => void }) {
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState(app.name);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);

  async function handleRename(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    try {
      await api.patch(`/v1/apps/${app.id}`, { name });
      setEditingName(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to rename");
    }
  }

  async function handleDelete() {
    if (!confirm(`Delete app "${app.name}"?`)) return;
    setDeleting(true);
    setError("");
    try {
      await api.delete(`/v1/apps/${app.id}`);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete");
      setDeleting(false);
    }
  }

  return (
    <Card
      className="border-l-4"
      style={{ borderLeftColor: projectColor }}
    >
      <CardHeader>
        {editingName ? (
          <form onSubmit={handleRename} className="flex items-center gap-2">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="h-7 text-sm"
              autoFocus
            />
            <Button type="submit" size="sm" variant="ghost">Save</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setEditingName(false); setName(app.name); }}>
              Cancel
            </Button>
          </form>
        ) : (
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">{app.name}</CardTitle>
            <div className="flex gap-1">
              <Button variant="ghost" size="icon" onClick={() => setEditingName(true)}>
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button variant="ghost" size="icon" onClick={handleDelete} disabled={deleting}>
                <Trash2 className="h-3.5 w-3.5 text-destructive" />
              </Button>
            </div>
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {error && <p className="text-destructive">{error}</p>}
        <div className="flex justify-between">
          <span className="text-muted-foreground">Platform</span>
          <span>{PLATFORM_OPTIONS.find((p) => p.value === app.platform)?.label ?? app.platform}</span>
        </div>
        {app.bundle_id && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">{bundleIdLabel(app)}</span>
            <span className="font-mono text-xs">{app.bundle_id}</span>
          </div>
        )}
        {(app.platform === "apple" || app.platform === "android") && (
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Store rating</span>
            {app.platform === "apple" ? (
              <RatingBadge
                rating={app.worldwide_average_rating}
                count={app.worldwide_rating_count}
                currentVersionRating={app.worldwide_current_version_rating}
                currentVersionRatingCount={app.worldwide_current_version_rating_count}
              />
            ) : (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Star className="h-3 w-3" /> Play Store ratings coming soon
              </span>
            )}
          </div>
        )}
        {app.platform === "apple" && app.worldwide_rating_count !== null && app.worldwide_rating_count > 0 && (
          <RatingByCountryGrid projectId={app.project_id} appId={app.id} />
        )}
        {app.client_secret && (
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Client Secret</span>
            <div className="flex items-center gap-1">
              <code className="bg-muted px-1.5 py-0.5 text-xs">
                {app.client_secret.slice(0, 20)}...
              </code>
              <CopyButton text={app.client_secret} />
            </div>
          </div>
        )}
        <div className="flex gap-3 pt-1">
          <Link
            href={`/dashboard/users?app_id=${app.id}`}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <Users className="h-3 w-3" />
            Users
          </Link>
          <Link
            href={`/dashboard/events?app_id=${app.id}`}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <ScrollText className="h-3 w-3" />
            Events
          </Link>
          {app.platform === "apple" && (app.worldwide_average_rating ?? 0) > 0 && (
            <Link
              href={`/dashboard/reviews?app_id=${app.id}`}
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              <Star className="h-3 w-3" />
              Reviews
            </Link>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

import React from 'react';

export const DU_STYLE_ATTRIBUTE = 'data-du-styles';

/**
 * Complete `.du-root` scoped stylesheet.
 * Strictly consumes DeepSeek Harness official `--dsw-alias-*`, `--dsw-radius-*`,
 * `--dsw-font-family`, and `--ds-font-family-code` CSS custom properties with zero
 * hardcoded hex/rgb/hsl color literals for native Light/Dark dual-theme compatibility.
 */
export const DU_STYLES = `
.du-root {
  box-sizing: border-box;
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
  color: var(--dsw-alias-label-primary, currentColor);
  background: transparent;
  font-size: 13px;
  line-height: 20px;
  position: relative;
  width: 100%;
  min-width: 0;
  -webkit-font-smoothing: antialiased;
}

.du-root *,
.du-root *::before,
.du-root *::after {
  box-sizing: border-box;
}

.du-root.du-panel {
  display: flex;
  flex-direction: column;
}

.du-root .du-panel-body {
  container-type: inline-size;
  container-name: du-panel;
  min-width: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
}

.du-root .du-scroll {
  flex: 0 0 auto;
  padding: 30px 44px 28px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.du-root .du-container {
  width: 100%;
  max-width: 860px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.du-root .du-mono {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-variant-numeric: tabular-nums;
}

/* Page Header & Breadcrumb */
.du-root .du-page-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.du-root .du-page-head-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.du-root .du-page-title {
  margin: 0;
  font-size: 21px;
  font-weight: 500;
  line-height: 28px;
  letter-spacing: -0.015em;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-page-sub {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-crumb {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
  margin-bottom: 2px;
}

.du-root .du-crumb-btn {
  border: none;
  background: transparent;
  padding: 2px 4px;
  margin-left: -4px;
  border-radius: var(--dsw-radius-xs, 4px);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  cursor: pointer;
}

.du-root .du-crumb-cur {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

/* Buttons & Interactive Controls */
.du-root .du-btn {
  height: 32px;
  padding: 0 13px;
  border-radius: var(--dsw-radius-sm, 8px);
  font: 500 12.5px/1 var(--dsw-font-family, inherit);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, opacity 140ms ease;
}

.du-root .du-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.du-root .du-btn--sm {
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 6px;
}

.du-root .du-btn--primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-inverted);
  border-color: transparent;
}

.du-root .du-btn--soft {
  background: var(--dsw-alias-button-primary-dimmed);
  border-color: transparent;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-btn--ghost {
  border-color: transparent;
  color: var(--dsw-alias-label-secondary);
}

.du-root .du-btn--danger {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2));
  background: var(--dsw-alias-state-error-tertiary);
}

.du-root .du-icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  cursor: pointer;
  flex: none;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
}

.du-root .du-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.du-root .du-icon-btn--pinned {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}

.du-root button:focus-visible,
.du-root input:focus-visible,
.du-root a:focus-visible,
.du-root [tabindex]:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

@media (hover: hover) {
  .du-root .du-btn:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .du-root .du-btn--primary:not(:disabled):hover {
    background: var(--dsw-alias-button-primary-fill);
    opacity: 0.88;
  }
  .du-root .du-btn--danger:not(:disabled):hover {
    background: var(--dsw-alias-state-error-tertiary);
    opacity: 0.9;
  }
  .du-root .du-icon-btn:not(:disabled):hover,
  .du-root .du-crumb-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
  .du-root .du-link:hover {
    text-decoration: underline;
  }
}

/* Chips & Status Badges */
.du-root .du-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font: 500 11.5px/1 var(--dsw-font-family, inherit);
  white-space: nowrap;
}

.du-root .du-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  display: block;
  flex: none;
}

.du-root .du-chip--neutral {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-chip--src {
  height: 20px;
  padding: 0 6px;
  border-radius: 5px;
  font: 500 11px/1 var(--ds-font-family-code, monospace);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-tertiary);
  border: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-chip--info {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
}

.du-root .du-chip--info .du-chip-dot {
  background: var(--dsw-alias-state-business-primary);
}

.du-root .du-chip--ok {
  background: var(--dsw-alias-state-success-tertiary);
  color: var(--dsw-alias-state-success-label, var(--dsw-alias-state-success-primary));
}

.du-root .du-chip--ok .du-chip-dot {
  background: var(--dsw-alias-state-success-primary);
}

.du-root .du-chip--warn {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}

.du-root .du-chip--warn .du-chip-dot {
  background: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warn-label));
}

.du-root .du-chip--err {
  background: var(--dsw-alias-state-error-tertiary);
  color: var(--dsw-alias-state-error-primary);
}

.du-root .du-chip--err .du-chip-dot {
  background: var(--dsw-alias-state-error-primary);
}

/* Status Card & Shield */
.du-root .du-status-card {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 16px 18px;
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}

.du-root .du-status-card--stack {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
}

.du-root .du-shield-box {
  width: 42px;
  height: 42px;
  border-radius: 10px;
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.du-root .du-shield-box--ok {
  background: var(--dsw-alias-state-success-tertiary);
  color: var(--dsw-alias-state-success-label, var(--dsw-alias-state-success-primary));
}

.du-root .du-shield-box--warn {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}

.du-root .du-shield-box--sm {
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-sm, 8px);
}

.du-root .du-status-info {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.du-root .du-status-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-status-name {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-ver-pill {
  font: 500 12px/1.4 var(--ds-font-family-code, monospace);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  padding: 3px 7px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-status-meta {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-status-acts {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  flex-wrap: wrap;
}

/* Inline Banners & Alerts */
.du-root .du-banner {
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 10px 14px;
  font-size: 12.5px;
  line-height: 19px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}

.du-root .du-banner--warn {
  background: var(--dsw-alias-state-warn-tertiary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)) 35%, transparent);
}

.du-root .du-banner--err {
  background: var(--dsw-alias-state-error-tertiary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
}

.du-root .du-banner--ok {
  background: var(--dsw-alias-state-success-tertiary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, transparent);
}

.du-root .du-banner--info {
  background: var(--dsw-alias-state-business-tertiary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, transparent);
}

.du-root .du-banner-body {
  flex: 1 1 240px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  word-break: break-word;
}

.du-root .du-banner > .du-btn {
  flex: none;
}

.du-root .du-banner-title {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-banner--err .du-banner-title {
  color: var(--dsw-alias-state-error-primary);
}

/* Toolbar: Segmented Filter + Search */
.du-root .du-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.du-root .du-seg-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  max-width: 100%;
  flex-wrap: wrap;
}

.du-root .du-seg-tab {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  border: none;
  background: transparent;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font: 500 12px/1 var(--dsw-font-family, inherit);
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  white-space: nowrap;
}

.du-root .du-seg-tab--on {
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-seg-count {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-search-wrap {
  flex: 1;
  min-width: 180px;
  height: 32px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  padding: 0 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: 400 12.5px/1 var(--dsw-font-family, inherit);
}

.du-root .du-search-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

/* Plugin Cards */
.du-root .du-plist {
  display: flex;
  flex-direction: column;
  gap: 8px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.du-root .du-pcard {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 11px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.du-root .du-pcard-main {
  display: flex;
  align-items: center;
  gap: 12px;
}

.du-root .du-pcard--err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l2));
}

.du-root .du-pcard--dim {
  opacity: 0.78;
}

.du-root .du-pbody {
  flex: 1 1 200px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.du-root .du-phead {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-pname {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}

.du-root .du-pver {
  font: 400 12px/1.4 var(--ds-font-family-code, monospace);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary);
}

.du-root .du-pver-next {
  color: var(--dsw-alias-state-business-primary);
  font-weight: 500;
}

.du-root .du-pdesc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-word;
}

.du-root .du-pdesc--err {
  color: var(--dsw-alias-state-error-primary);
}

.du-root .du-code {
  font-family: var(--ds-font-family-code, monospace);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-primary);
}

.du-root .du-pacts {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  flex-wrap: wrap;
  max-width: 100%;
}

/* Toggle Switch */
.du-root .du-switch {
  width: 34px;
  height: 19px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  position: relative;
  flex: none;
  cursor: pointer;
  transition: background-color 140ms ease;
}

.du-root .du-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.du-root .du-switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
  transition: transform 140ms ease;
}

.du-root .du-switch--on {
  background: var(--dsw-alias-button-primary-fill);
}

.du-root .du-switch--on::after {
  transform: translateX(15px);
  background: var(--dsw-alias-label-primary-inverted);
  border-color: transparent;
}

/* Checkbox */
.du-root .du-checkbox {
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--dsw-alias-button-primary-fill);
  cursor: pointer;
  flex: none;
}

/* Preflight View */
.du-root .du-breaking-box {
  background: var(--dsw-alias-state-warn-tertiary);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)) 35%, transparent);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 9px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.du-root .du-stat-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 8px;
}

.du-root .du-stat-tile {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.du-root .du-stat-label {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.du-root .du-stat-value {
  font: 600 16px/1 var(--ds-font-family-code, monospace);
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
  flex: none;
  white-space: nowrap;
}

.du-root .du-sdot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex: none;
}

.du-root .du-sdot--err {
  background: var(--dsw-alias-state-error-primary);
}

.du-root .du-sdot--info {
  background: var(--dsw-alias-state-business-primary);
}

.du-root .du-sdot--warn {
  background: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warn-label));
}

.du-root .du-sdot--ok {
  background: var(--dsw-alias-state-success-primary);
}

.du-root .du-rgroup {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.du-root .du-rgroup-hd {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-rgroup-hint {
  font-weight: 400;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-rgroup-fold {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}

.du-root .du-hits-box {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.du-root .du-hit-item {
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.du-root .du-hit-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}

.du-root .du-hit-snippet {
  margin: 0;
  font: 400 11.5px/17px var(--ds-font-family-code, monospace);
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  word-break: break-all;
}

.du-root .du-link {
  color: var(--dsw-alias-link, var(--dsw-alias-state-business-primary));
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
}

.du-root .du-sticky-foot {
  position: sticky;
  bottom: 0;
  margin-top: 16px;
  background: var(--dsw-alias-bg-layer-1);
  border-top: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 -6px 16px color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent);
  padding: 14px 44px;
  display: flex;
  justify-content: center;
  z-index: 10;
}

.du-root .du-sticky-stack {
  width: 100%;
  max-width: 860px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.du-root .du-sticky-err {
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-state-error-tertiary);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 17px;
}

.du-root .du-sticky-err-badge {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  flex: none;
  margin-top: 1px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-inverted);
}

.du-root .du-sticky-err-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.du-root .du-sticky-inner {
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.du-root .du-sticky-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
}

.du-root .du-sticky-inner .du-btn {
  white-space: normal;
  text-align: center;
  min-height: 32px;
  height: auto;
  padding: 6px 13px;
  max-width: 100%;
  line-height: 1.35;
}

.du-root .du-snap-opt {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  flex: 1 1 240px;
  min-width: 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.du-root .du-snap-opt-title {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

.du-root .du-snap-warn {
  font-size: 11.5px;
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}

/* Progress Timeline */
.du-root .du-pbar-wrap {
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2));
  overflow: hidden;
  margin-top: 8px;
}

.du-root .du-pbar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  transition: width 220ms ease;
}

.du-root .du-pbar-fill--ok {
  background: var(--dsw-alias-state-success-primary);
}

.du-root .du-pbar-fill--err {
  background: var(--dsw-alias-state-error-primary);
}

.du-root .du-timeline {
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 6px 16px;
}

.du-root .du-tstep {
  display: flex;
  gap: 12px;
  padding: 13px 0;
}

.du-root .du-tstep + .du-tstep {
  border-top: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-tglyph {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  flex: none;
  margin-top: 1px;
}

.du-root .du-tglyph--completed {
  background: var(--dsw-alias-state-success-tertiary);
  color: var(--dsw-alias-state-success-label, var(--dsw-alias-state-success-primary));
}

.du-root .du-tglyph--running {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  animation: du-pulse 1.5s ease-in-out infinite;
}

.du-root .du-tglyph--waiting-user {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}

.du-root .du-tglyph--failed {
  background: var(--dsw-alias-state-error-tertiary);
  color: var(--dsw-alias-state-error-primary);
}

.du-root .du-tglyph--pending,
.du-root .du-tglyph--skipped {
  border: 1.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-tbody {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.du-root .du-ttop {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-ttitle {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-tstep--pending .du-ttitle,
.du-root .du-tstep--skipped .du-ttitle {
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-tmeta {
  margin-left: auto;
  font: 400 11.5px/1 var(--ds-font-family-code, monospace);
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-tdesc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-word;
}

.du-root .du-log-line {
  margin-top: 6px;
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-border-l1);
  font: 400 11.5px/18px var(--ds-font-family-code, monospace);
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.du-root .du-log-detail {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-border-l1);
  font: 400 11.5px/18px var(--ds-font-family-code, monospace);
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Snapshot Drawer (436px Slide-Over) */
.du-root .du-drawer-backdrop {
  position: fixed;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1, color-mix(in srgb, var(--dsw-alias-label-primary) 35%, transparent));
  display: flex;
  justify-content: flex-end;
  z-index: 1100;
}

.du-root .du-drawer-scrim {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: none;
  margin: 0;
  padding: 0;
  background: transparent;
  cursor: default;
}

.du-root .du-drawer {
  position: relative;
  z-index: 1;
  width: 436px;
  max-width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: none;
  border-left: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  display: flex;
  flex-direction: column;
  animation: du-slide-in 180ms ease-out;
}

.du-root .du-drawer-hd {
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.du-root .du-drawer-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.du-root .du-dsec-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-qcard {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.du-root .du-snap-card {
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 11px 13px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.du-root .du-snap-card--cur {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--dsw-alias-border-l2));
}

.du-root .du-snap-top {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.du-root .du-snap-id {
  font: 500 12px/1 var(--ds-font-family-code, monospace);
  color: var(--dsw-alias-label-primary);
}

.du-root .du-snap-time {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}

.du-root .du-snap-acts {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-confirm-box {
  margin-top: 4px;
  padding: 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-state-warn-tertiary);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)) 35%, transparent);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}

.du-root .du-drawer-foot {
  padding: 12px 20px 16px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary);
}

/* Main Chat Toolview Card */
.du-root.du-toolview {
  max-width: 760px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: transparent;
}

.du-root .du-tool-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 4px 11px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  align-self: flex-start;
  flex-wrap: wrap;
}

.du-root .du-copilot-card {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, 16px);
  overflow: hidden;
}

.du-root .du-cc-head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.du-root .du-cc-body {
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.du-root .du-cc-pills {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.du-root .du-cc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.du-root .du-cc-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
}

.du-root .du-cc-row-txt {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-word;
}

.du-root .du-cc-foot {
  padding: 11px 18px;
  background: var(--dsw-alias-bg-layer-2);
  border-top: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.du-root .du-empty {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 24px 18px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

@keyframes du-pulse {
  0%, 100% {
    opacity: 1;
  }
  50% {
    opacity: 0.55;
  }
}

@keyframes du-slide-in {
  from {
    transform: translateX(20px);
    opacity: 0;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}

@media (max-width: 900px) {
  .du-root .du-scroll {
    padding: 4px 0 20px;
  }
  .du-root .du-sticky-foot {
    border: 1px solid var(--dsw-alias-border-l2);
    border-bottom: none;
    border-radius: var(--dsw-radius-md, 12px) var(--dsw-radius-md, 12px) 0 0;
    padding: 12px 14px;
  }
  .du-root .du-sticky-foot::after {
    content: '';
    position: absolute;
    left: -1px;
    right: -1px;
    top: 100%;
    height: 26px;
    background: var(--dsw-alias-bg-layer-1);
    border-left: 1px solid var(--dsw-alias-border-l2);
    border-right: 1px solid var(--dsw-alias-border-l2);
    pointer-events: none;
  }
  .du-root .du-stat-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .du-root .du-stat-tile {
    min-width: 0;
  }
  .du-root .du-stat-label {
    min-width: 0;
    line-height: 18px;
  }
  .du-root .du-stat-value {
    flex: none;
    white-space: nowrap;
  }
  .du-root .du-status-info {
    min-width: 0;
    flex: 1 1 220px;
  }
  .du-root .du-seg-tabs {
    max-width: 100%;
    flex-wrap: wrap;
  }
  .du-root .du-pcard-main {
    flex-wrap: wrap;
  }
  .du-root .du-status-acts {
    width: 100%;
    justify-content: flex-start;
  }
  .du-root .du-banner {
    flex-direction: column;
    align-items: stretch;
  }
  .du-root .du-banner-body {
    flex: 0 1 auto;
  }
  .du-root .du-banner > .du-btn {
    align-self: flex-start;
  }
  .du-root .du-drawer {
    width: 100%;
  }
}

@container du-panel (max-width: 720px) {
  .du-root .du-scroll {
    padding: 4px 0 20px;
  }
  .du-root .du-sticky-foot {
    border: 1px solid var(--dsw-alias-border-l2);
    border-bottom: none;
    border-radius: var(--dsw-radius-md, 12px) var(--dsw-radius-md, 12px) 0 0;
    padding: 12px 14px;
  }
  .du-root .du-sticky-foot::after {
    content: '';
    position: absolute;
    left: -1px;
    right: -1px;
    top: 100%;
    height: 26px;
    background: var(--dsw-alias-bg-layer-1);
    border-left: 1px solid var(--dsw-alias-border-l2);
    border-right: 1px solid var(--dsw-alias-border-l2);
    pointer-events: none;
  }
  .du-root .du-stat-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .du-root .du-stat-tile {
    min-width: 0;
  }
  .du-root .du-stat-label {
    min-width: 0;
    line-height: 18px;
  }
  .du-root .du-stat-value {
    flex: none;
    white-space: nowrap;
  }
  .du-root .du-status-info {
    min-width: 0;
    flex: 1 1 220px;
  }
  .du-root .du-seg-tabs {
    max-width: 100%;
    flex-wrap: wrap;
  }
  .du-root .du-status-acts {
    width: 100%;
    justify-content: flex-start;
  }
  .du-root .du-banner {
    flex-direction: column;
    align-items: stretch;
  }
  .du-root .du-banner-body {
    flex: 0 1 auto;
  }
  .du-root .du-banner > .du-btn {
    align-self: flex-start;
  }
}

@container du-panel (max-width: 640px) {
  .du-root .du-pcard-main {
    flex-wrap: wrap;
  }
}

@media (prefers-reduced-motion: reduce) {
  .du-root .du-btn,
  .du-root .du-icon-btn,
  .du-root .du-switch,
  .du-root .du-switch::after,
  .du-root .du-pbar-fill {
    transition: none;
  }
  .du-root .du-tglyph--running,
  .du-root .du-drawer {
    animation: none;
  }
}
`;

const styleMountCounts = new WeakMap<Document, number>();

/**
 * Idempotently injects a single `<style data-du-styles>` tag into `doc.head`
 * and returns a reference-counted cleanup function that removes the tag when
 * the last consumer unmounts.
 */
export function mountDuStyles(doc?: Document): () => void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc || !targetDoc.head) {
    return () => {};
  }

  let styleEl = targetDoc.head.querySelector<HTMLStyleElement>(`style[${DU_STYLE_ATTRIBUTE}]`);
  if (!styleEl) {
    styleEl = targetDoc.createElement('style');
    styleEl.setAttribute(DU_STYLE_ATTRIBUTE, 'true');
    styleEl.textContent = DU_STYLES;
    targetDoc.head.appendChild(styleEl);
  }

  const nextCount = (styleMountCounts.get(targetDoc) ?? 0) + 1;
  styleMountCounts.set(targetDoc, nextCount);

  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const current = styleMountCounts.get(targetDoc) ?? 0;
    const remaining = Math.max(0, current - 1);
    if (remaining === 0) {
      styleMountCounts.delete(targetDoc);
      const existing = targetDoc.head.querySelector<HTMLStyleElement>(
        `style[${DU_STYLE_ATTRIBUTE}]`,
      );
      existing?.remove();
    } else {
      styleMountCounts.set(targetDoc, remaining);
    }
  };
}

export function useDuStyles(): void {
  React.useEffect(() => mountDuStyles(), []);
}

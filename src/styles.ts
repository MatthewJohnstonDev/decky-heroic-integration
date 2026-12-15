export const HEROIC_PAGE_CSS = `
.dhi-page {
  position: relative;
  height: 100vh;
  overflow-y: auto;
  padding: 56px 28px 84px;
  background: radial-gradient(circle at 18% 0%, #1b2f44 0%, #0e141b 55%, #0a0f15 100%);
  color: #edf4fb;
  box-sizing: border-box;
  font-family: "Motiva Sans", system-ui, -apple-system, sans-serif;
}

.dhi-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}

.dhi-title-group {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dhi-title {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: #ffffff;
}

.dhi-subtitle {
  font-size: 13px;
  color: #9ab3c9;
}

.dhi-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.dhi-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.dhi-pill {
  padding: 7px 14px !important;
  min-width: 0 !important;
  width: auto !important;
  border-radius: 6px !important;
  font-size: 13px !important;
  font-weight: 600 !important;
  background: rgba(255, 255, 255, 0.08) !important;
  color: #d6e4f0 !important;
  border: 1px solid rgba(255, 255, 255, 0.1) !important;
}

.dhi-pill-active {
  background: linear-gradient(135deg, #1a9fff 0%, #1175c2 100%) !important;
  color: #ffffff !important;
  border-color: rgba(122, 203, 255, 0.7) !important;
}

.dhi-search-wrap {
  flex: 1 1 220px;
  max-width: 340px;
}

.dhi-grid-row {
  display: grid;
  gap: 14px;
  margin-bottom: 14px;
}

.dhi-card {
  position: relative;
  display: flex;
  flex-direction: column;
  background: #16212e;
  border-radius: 8px;
  overflow: hidden;
  border: 2px solid rgba(255, 255, 255, 0.06);
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
  cursor: pointer;
}

.dhi-card.gpfocus,
.dhi-card:focus,
.dhi-card:hover {
  transform: translateY(-3px) scale(1.015);
  border-color: #66c0f4;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55), 0 0 0 2px rgba(102, 192, 244, 0.35);
  outline: none;
}

.dhi-card-art {
  position: relative;
  width: 100%;
  aspect-ratio: 2 / 3;
  background: linear-gradient(160deg, #223549 0%, #121b26 100%);
  overflow: hidden;
}

.dhi-card-art img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.dhi-card-art-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 16px;
  box-sizing: border-box;
  font-size: 16px;
  font-weight: 700;
  color: #cfe3f5;
  background: linear-gradient(145deg, #203448 0%, #131f2c 100%);
}

.dhi-card-badges {
  position: absolute;
  top: 8px;
  left: 8px;
  right: 8px;
  display: flex;
  justify-content: space-between;
  gap: 6px;
  pointer-events: none;
}

.dhi-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
  background: rgba(10, 16, 23, 0.86);
  color: #e4eef7;
  border: 1px solid rgba(255, 255, 255, 0.14);
}

.dhi-badge-installed {
  background: rgba(31, 128, 72, 0.92);
  color: #e9fff1;
  border-color: rgba(114, 235, 162, 0.5);
}

.dhi-badge-shortcut {
  background: rgba(26, 122, 196, 0.92);
  color: #eef8ff;
}

.dhi-card-body {
  padding: 10px 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dhi-card-title {
  font-size: 14px;
  font-weight: 600;
  color: #f3f7fb;
  line-height: 1.3;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 36px;
}

.dhi-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 11px;
  color: #99b2c7;
}

.dhi-detail-hero {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  background: #14202d;
  border: 1px solid rgba(255, 255, 255, 0.08);
  margin-bottom: 18px;
}

.dhi-detail-backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.25;
  filter: blur(2px);
}

.dhi-detail-hero-inner {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding: 20px;
  background: linear-gradient(90deg, rgba(14, 21, 29, 0.94) 0%, rgba(14, 21, 29, 0.78) 65%, rgba(14, 21, 29, 0.88) 100%);
}

.dhi-detail-cover {
  width: 156px;
  height: 234px;
  border-radius: 7px;
  overflow: hidden;
  flex-shrink: 0;
  background: #1c2c3d;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.5);
}

.dhi-detail-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.dhi-detail-main {
  flex: 1 1 320px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dhi-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 6px;
}

.dhi-btn-primary {
  background: linear-gradient(135deg, #2fb35a 0%, #208843 100%) !important;
  color: #ffffff !important;
  font-weight: 700 !important;
  padding: 9px 18px !important;
  width: auto !important;
  min-width: 150px !important;
}

.dhi-btn-secondary {
  background: rgba(255, 255, 255, 0.11) !important;
  color: #eaf3fb !important;
  padding: 9px 16px !important;
  width: auto !important;
}

.dhi-section {
  background: rgba(22, 33, 46, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  padding: 16px 18px;
  margin-bottom: 14px;
}

.dhi-section-title {
  font-size: 13px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: #8bb5d8;
  margin-bottom: 10px;
}

.dhi-provenance-banner {
  background: rgba(102, 192, 244, 0.1);
  border-left: 3px solid #66c0f4;
  padding: 8px 12px;
  border-radius: 4px;
  font-size: 12px;
  color: #c2dff5;
  margin-bottom: 12px;
}

.dhi-shots {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding-bottom: 6px;
}

.dhi-shots img {
  height: 124px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  flex-shrink: 0;
}

.dhi-status-banner {
  padding: 10px 14px;
  border-radius: 6px;
  background: rgba(26, 159, 255, 0.14);
  border: 1px solid rgba(102, 192, 244, 0.35);
  color: #d9efff;
  font-size: 13px;
  margin-bottom: 12px;
}

.dhi-warning-banner {
  padding: 10px 14px;
  border-radius: 6px;
  background: rgba(238, 169, 64, 0.14);
  border: 1px solid rgba(238, 169, 64, 0.4);
  color: #ffe3b0;
  font-size: 13px;
  margin-bottom: 12px;
}
`;

export function protonTierColor(tier?: string | null): string {
  switch ((tier || "").toLowerCase()) {
    case "native":
      return "#4fc3f7";
    case "platinum":
      return "#b4c7dc";
    case "gold":
      return "#cfb53b";
    case "silver":
      return "#a6a6a6";
    case "bronze":
      return "#cd7f32";
    case "borked":
      return "#e05252";
    default:
      return "#8ea4b8";
  }
}

export function deckCompatColor(category?: number | null): string {
  switch (category) {
    case 3:
      return "#46c96c";
    case 2:
      return "#e5b842";
    case 1:
      return "#e05a5a";
    default:
      return "#8ea4b8";
  }
}

export function storeAccent(store: string): string {
  switch (store) {
    case "Epic":
      return "#d6e2ec";
    case "GOG":
      return "#b680ff";
    case "Amazon":
      return "#ffad42";
    default:
      return "#66c0f4";
  }
}

export class ElevationChart {
  constructor(canvas, { onScrub, onScrubEnd } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onScrub = onScrub;
    this.onScrubEnd = onScrubEnd;
    this.points = [];
    this.units = 'metric';
    this.theme = 'light';
    this.hoverIdx = null;
    this._bindEvents();
  }

  setData(flatPoints, { units = 'metric', theme = 'light' } = {}) {
    this.points = (flatPoints || []).filter((p) => p.ele !== null && Number.isFinite(p.ele));
    this.units = units;
    this.theme = theme;
    this.hoverIdx = null;
    this.render();
  }

  render() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(120, rect.width);
    const h = Math.max(96, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const isDark = this.theme === 'dark';

    if (this.points.length < 2) {
      ctx.font = '500 12px Inter, system-ui, sans-serif';
      ctx.fillStyle = isDark ? 'rgba(200, 214, 204, 0.6)' : 'rgba(65, 76, 62, 0.6)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No elevation data in this GPX file', w / 2, h / 2);
      ctx.restore();
      return;
    }

    const pad = { top: 14, right: 12, bottom: 24, left: 42 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;

    const isImp = this.units === 'imperial';
    const eleFactor = isImp ? 3.28084 : 1;
    const distFactor = isImp ? 0.000621371 : 0.001;
    const eleUnit = isImp ? 'ft' : 'm';
    const distUnit = isImp ? 'mi' : 'km';

    const totalDist = this.points[this.points.length - 1].dist || 1;
    let minEle = Infinity;
    let maxEle = -Infinity;
    for (const p of this.points) {
      if (p.ele < minEle) minEle = p.ele;
      if (p.ele > maxEle) maxEle = p.ele;
    }
    const span = Math.max(25, maxEle - minEle);
    const yMin = minEle - span * 0.08;
    const yMax = maxEle + span * 0.12;

    const xOf = (d) => pad.left + (d / totalDist) * cw;
    const yOf = (e) => pad.top + ch - ((e - yMin) / (yMax - yMin)) * ch;

    // Horizontal grid lines
    ctx.strokeStyle = isDark ? 'rgba(215, 228, 220, 0.10)' : 'rgba(27, 36, 30, 0.09)';
    ctx.lineWidth = 1;
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = isDark ? 'rgba(215, 228, 220, 0.55)' : 'rgba(65, 76, 62, 0.65)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const ticks = 3;
    for (let i = 0; i <= ticks; i++) {
      const val = yMin + ((yMax - yMin) * i) / ticks;
      const y = yOf(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.fillText(`${Math.round(val * eleFactor)}${i === ticks ? eleUnit : ''}`, pad.left - 6, y);
    }

    // Distance X labels
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const dTicks = 4;
    for (let i = 0; i <= dTicks; i++) {
      const d = (totalDist * i) / dTicks;
      const x = xOf(d);
      const txt = `${(d * distFactor).toFixed(totalDist * distFactor >= 10 ? 0 : 1)}${i === dTicks ? distUnit : ''}`;
      ctx.fillText(txt, Math.max(pad.left + 10, Math.min(w - pad.right - 10, x)), pad.top + ch + 6);
    }

    // Filled terrain area under curve
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + ch);
    grad.addColorStop(0, isDark ? 'rgba(224, 90, 46, 0.38)' : 'rgba(200, 75, 36, 0.24)');
    grad.addColorStop(1, isDark ? 'rgba(224, 90, 46, 0.02)' : 'rgba(200, 75, 36, 0.02)');

    ctx.beginPath();
    ctx.moveTo(xOf(this.points[0].dist), pad.top + ch);
    for (const p of this.points) {
      ctx.lineTo(xOf(p.dist), yOf(p.ele));
    }
    ctx.lineTo(xOf(this.points[this.points.length - 1].dist), pad.top + ch);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Elevation ridge line
    ctx.beginPath();
    for (let i = 0; i < this.points.length; i++) {
      const p = this.points[i];
      if (i === 0) ctx.moveTo(xOf(p.dist), yOf(p.ele));
      else ctx.lineTo(xOf(p.dist), yOf(p.ele));
    }
    ctx.strokeStyle = isDark ? '#E86A42' : '#C84B24';
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Scrub cursor
    if (this.hoverIdx !== null && this.points[this.hoverIdx]) {
      const pt = this.points[this.hoverIdx];
      const hx = xOf(pt.dist);
      const hy = yOf(pt.ele);

      ctx.beginPath();
      ctx.setLineDash([3, 3]);
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + ch);
      ctx.strokeStyle = isDark ? 'rgba(247, 245, 240, 0.55)' : 'rgba(27, 36, 30, 0.45)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(hx, hy, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#C84B24';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();

      // Compact tooltip pill
      const tip = `${Math.round(pt.ele * eleFactor)} ${eleUnit} · ${(pt.dist * distFactor).toFixed(2)} ${distUnit}`;
      ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      const tw = ctx.measureText(tip).width + 12;
      const tx = Math.max(pad.left, Math.min(w - pad.right - tw, hx - tw / 2));
      ctx.beginPath();
      ctx.roundRect(tx, 2, tw, 18, 6);
      ctx.fillStyle = isDark ? '#243129' : '#1B241E';
      ctx.fill();
      ctx.fillStyle = '#F7F5F0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tip, tx + tw / 2, 11.5);
    }

    ctx.restore();
    this._pad = pad;
    this._cw = cw;
    this._totalDist = totalDist;
  }

  _scrubAt(clientX) {
    if (!this.points.length || !this._pad) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, (x - this._pad.left) / this._cw));
    const targetDist = ratio * this._totalDist;

    let closestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < this.points.length; i++) {
      const diff = Math.abs(this.points[i].dist - targetDist);
      if (diff < bestDiff) {
        bestDiff = diff;
        closestIdx = i;
      }
    }
    this.hoverIdx = closestIdx;
    this.render();
    this.onScrub?.(this.points[closestIdx]);
  }

  _bindEvents() {
    let dragging = false;
    this.canvas.style.touchAction = 'none';
    this.canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this._scrubAt(e.clientX);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (dragging || e.pointerType === 'mouse') {
        this._scrubAt(e.clientX);
      }
    });
    const end = () => {
      dragging = false;
      this.hoverIdx = null;
      this.render();
      this.onScrubEnd?.();
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.canvas.addEventListener('pointerleave', () => {
      if (!dragging) end();
    });
  }
}

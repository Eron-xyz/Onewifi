import React from 'react';
import type { TelemetryPoint } from '../types';

function formatRateLabel(mbps: number): string {
  if (!mbps) return '0';
  if (mbps < 1) return `${Math.round(mbps * 1000)} kbps`;
  return `${mbps < 10 ? mbps.toFixed(1) : Math.round(mbps)} Mbps`;
}

export const BandwidthChart: React.FC<{ history: TelemetryPoint[] }> = ({ history }) => {
  // Compact 420-wide coordinate system so axis typography stays crisp & legible on 360px-430px phones
  const width = 420;
  const height = 152;
  const pad = { top: 14, right: 10, bottom: 24, left: 68 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const points = history.length
    ? history
    : [{ ts: 0, label: '--', downMbps: 0, upMbps: 0, pingMs: 0, jitterMs: 0, packetLossPct: 0 }];

  const rawMax = Math.max(...points.map((p) => Math.max(p.downMbps, p.upMbps)));
  const peak = rawMax < 0.2 ? 0.5 : rawMax < 1 ? 1.5 : rawMax < 5 ? 6 : Math.ceil(rawMax * 1.25);

  const toPath = (key: 'downMbps' | 'upMbps') =>
    points
      .map((p, i) => {
        const x = pad.left + (i / Math.max(1, points.length - 1)) * innerW;
        const y = pad.top + innerH - (Math.min(p[key], peak) / peak) * innerH;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  const toArea = (key: 'downMbps' | 'upMbps') => {
    const line = toPath(key);
    return `${line} L${(pad.left + innerW).toFixed(1)},${pad.top + innerH} L${pad.left},${pad.top + innerH} Z`;
  };

  return (
    <div className="w-full overflow-hidden">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-auto block" role="img" aria-label="Download and upload activity over time">
        <defs>
          <linearGradient id="onyxDown" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6ce5ca" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#6ce5ca" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {[0, 0.5, 1].map((lvl) => {
          const y = pad.top + innerH - lvl * innerH;
          return (
            <g key={lvl}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="#334848" strokeDasharray="2 4" />
              <text x={pad.left - 7} y={y + 4} textAnchor="end" className="fill-zinc-400 text-[11px] font-mono tabular-nums">
                {formatRateLabel(peak * lvl)}
              </text>
            </g>
          );
        })}

        <path d={toArea('downMbps')} fill="url(#onyxDown)" />
        <path d={toPath('downMbps')} fill="none" stroke="#6ce5ca" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        <path d={toPath('upMbps')} fill="none" stroke="#b5b5ff" strokeWidth="1.5" strokeDasharray="3 3" strokeLinecap="round" strokeLinejoin="round" />

        {points.length > 1 && (
          <>
            <text x={pad.left} y={height - 4} className="fill-zinc-400 text-[11px] font-mono tabular-nums">
              {points[0].label}
            </text>
            <text x={width - pad.right} y={height - 4} textAnchor="end" className="fill-zinc-400 text-[11px] font-mono tabular-nums">
              {points[points.length - 1].label}
            </text>
          </>
        )}
      </svg>
    </div>
  );
};

export const PingChart: React.FC<{ history: TelemetryPoint[] }> = ({ history }) => {
  const width = 420;
  const height = 152;
  const pad = { top: 14, right: 10, bottom: 24, left: 42 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const points = history.length
    ? history
    : [{ ts: 0, label: '--', downMbps: 0, upMbps: 0, pingMs: 0, jitterMs: 0, packetLossPct: 0 }];

  const rawMax = Math.max(...points.map((p) => p.pingMs));
  const peak = Math.max(25, Math.ceil((rawMax + 5) / 10) * 10);

  const toPath = (key: 'pingMs' | 'jitterMs') =>
    points
      .map((p, i) => {
        const x = pad.left + (i / Math.max(1, points.length - 1)) * innerW;
        const y = pad.top + innerH - (Math.min(p[key], peak) / peak) * innerH;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  return (
    <div className="w-full overflow-hidden">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-36 sm:h-40 block" role="img" aria-label="Internet latency and jitter chart">
        {[0, 0.5, 1].map((lvl) => {
          const y = pad.top + innerH - lvl * innerH;
          return (
            <g key={lvl}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="#1f1f27" strokeDasharray="2 4" />
              <text x={pad.left - 7} y={y + 4} textAnchor="end" className="fill-zinc-400 text-[11px] font-mono tabular-nums">
                {Math.round(peak * lvl)}ms
              </text>
            </g>
          );
        })}

        <path d={toPath('pingMs')} fill="none" stroke="#22c55e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        <path d={toPath('jitterMs')} fill="none" stroke="#a1a1aa" strokeWidth="1.4" strokeDasharray="3 3" strokeLinecap="round" />

        {points.length > 1 && (
          <>
            <text x={pad.left} y={height - 4} className="fill-zinc-400 text-[11px] font-mono tabular-nums">
              {points[0].label}
            </text>
            <text x={width - pad.right} y={height - 4} textAnchor="end" className="fill-zinc-400 text-[11px] font-mono tabular-nums">
              {points[points.length - 1].label}
            </text>
          </>
        )}
      </svg>
    </div>
  );
};

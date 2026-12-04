import React from 'react';
import type { TelemetryPoint } from '../types';

function formatRateLabel(mbps: number): string {
  if (mbps < 1) return `${Math.round(mbps * 1000)}K`;
  return `${mbps < 10 ? mbps.toFixed(1) : Math.round(mbps)}M`;
}

export const BandwidthChart: React.FC<{ history: TelemetryPoint[] }> = ({ history }) => {
  const width = 560;
  const height = 160;
  const pad = { top: 14, right: 12, bottom: 22, left: 44 };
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
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-32 sm:h-40 block">
        <defs>
          <linearGradient id="onyxDown" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {[0, 0.5, 1].map((lvl) => {
          const y = pad.top + innerH - lvl * innerH;
          return (
            <g key={lvl}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="#1d1d24" strokeDasharray="2 4" />
              <text x={pad.left - 8} y={y + 3} textAnchor="end" className="fill-zinc-500 text-[10px] font-mono">
                {formatRateLabel(peak * lvl)}
              </text>
            </g>
          );
        })}

        <path d={toArea('downMbps')} fill="url(#onyxDown)" />
        <path d={toPath('downMbps')} fill="none" stroke="#f4f4f5" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <path d={toPath('upMbps')} fill="none" stroke="#71717a" strokeWidth="1.4" strokeDasharray="3 3" strokeLinecap="round" strokeLinejoin="round" />

        {points.length > 1 && (
          <>
            <text x={pad.left} y={height - 3} className="fill-zinc-600 text-[10px] font-mono">
              {points[0].label}
            </text>
            <text x={width - pad.right} y={height - 3} textAnchor="end" className="fill-zinc-600 text-[10px] font-mono">
              {points[points.length - 1].label}
            </text>
          </>
        )}
      </svg>
    </div>
  );
};

export const PingChart: React.FC<{ history: TelemetryPoint[] }> = ({ history }) => {
  const width = 560;
  const height = 160;
  const pad = { top: 14, right: 12, bottom: 22, left: 44 };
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
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-32 sm:h-40 block">
        {[0, 0.5, 1].map((lvl) => {
          const y = pad.top + innerH - lvl * innerH;
          return (
            <g key={lvl}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="#1d1d24" strokeDasharray="2 4" />
              <text x={pad.left - 8} y={y + 3} textAnchor="end" className="fill-zinc-500 text-[10px] font-mono">
                {Math.round(peak * lvl)}ms
              </text>
            </g>
          );
        })}

        <path d={toPath('pingMs')} fill="none" stroke="#22c55e" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        <path d={toPath('jitterMs')} fill="none" stroke="#71717a" strokeWidth="1.3" strokeDasharray="3 3" strokeLinecap="round" />

        {points.length > 1 && (
          <>
            <text x={pad.left} y={height - 3} className="fill-zinc-600 text-[10px] font-mono">
              {points[0].label}
            </text>
            <text x={width - pad.right} y={height - 3} textAnchor="end" className="fill-zinc-600 text-[10px] font-mono">
              {points[points.length - 1].label}
            </text>
          </>
        )}
      </svg>
    </div>
  );
};

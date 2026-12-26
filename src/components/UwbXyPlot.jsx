import React, { useState } from 'react';

const RANGE_PRESETS_M = [1.5, 3, 5, 10];

// Fixed-scale 2D Local-ENU XY Plane Map (matches extra/uwb_gui.py: +X East/Right, +Y North/Up)
// Fixed scale prevents frame-by-frame auto-zoom jitter.
export function UwbXyPlot({ uwbStatus, trail = [], anchors = [], yawDeg = 0, onClearTrail }) {
  const [rangeM, setRangeM] = useState(3);
  const W = 320;
  const H = 260;
  const PAD = 26;
  const plotSize = Math.min(W - PAD * 2, H - PAD * 2);
  const offsetX = (W - plotSize) / 2;
  const offsetY = (H - plotSize) / 2;

  const minX = -rangeM;
  const maxX = rangeM;
  const minY = -rangeM;
  const maxY = rangeM;
  const stepM = rangeM <= 1.5 ? 0.5 : (rangeM <= 3 ? 1 : (rangeM <= 5 ? 1 : 2));

  const toPxX = (x) => offsetX + ((x - minX) / (maxX - minX)) * plotSize;
  const toPxY = (y) => offsetY + plotSize - ((y - minY) / (maxY - minY)) * plotSize;
  const pxPerMeter = plotSize / (maxX - minX);

  const ticks = [];
  for (let v = -Math.floor(rangeM / stepM) * stepM; v <= rangeM + 1e-6; v += stepM) {
    ticks.push(Number(v.toFixed(2)));
  }

  const trailPoints = trail
    .map((p) => `${toPxX(p.x).toFixed(1)},${toPxY(p.y).toFixed(1)}`)
    .join(' ');

  const hasPos = Boolean(uwbStatus?.valid && Number.isFinite(uwbStatus.xM) && Number.isFinite(uwbStatus.yM));
  const dronePxX = hasPos ? toPxX(uwbStatus.xM) : null;
  const dronePxY = hasPos ? toPxY(uwbStatus.yM) : null;
  const rmsePx = hasPos && uwbStatus.rmseMm > 0 ? Math.min(80, Math.max(3, (uwbStatus.rmseMm / 1000) * pxPerMeter)) : 0;
  const onlineMask = uwbStatus?.onlineMask ?? 0;

  return (
    <div className="uwb-xy-wrap">
      <div className="uwb-xy-toolbar">
        <span className="uwb-xy-caption">
          XY 俯视图 (ENU · ±{rangeM}m · {trail.length}点)
        </span>
        <div className="uwb-xy-controls">
          {RANGE_PRESETS_M.map((r) => (
            <button
              key={r}
              type="button"
              className={`uwb-xy-range ${rangeM === r ? 'active' : ''}`}
              onClick={() => setRangeM(r)}
            >
              ±{r}m
            </button>
          ))}
          {trail.length > 0 && onClearTrail && (
            <button type="button" className="uwb-xy-clear" onClick={onClearTrail}>
              清空
            </button>
          )}
        </div>
      </div>

      <svg className="uwb-xy-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="UWB XY 俯视平面定位图">
        <defs>
          <clipPath id="uwbPlotClip">
            <rect x={offsetX} y={offsetY} width={plotSize} height={plotSize} />
          </clipPath>
        </defs>
        <rect x="0" y="0" width={W} height={H} rx="6" fill="rgba(2, 6, 23, 0.84)" />
        <rect x={offsetX} y={offsetY} width={plotSize} height={plotSize} fill="none" stroke="rgba(148, 163, 184, 0.2)" />

        {/* Fixed isotropic grid */}
        {ticks.map((v) => {
          const px = toPxX(v);
          const py = toPxY(v);
          const isZero = Math.abs(v) < 1e-3;
          return (
            <g key={`t-${v}`}>
              <line
                x1={px} y1={offsetY} x2={px} y2={offsetY + plotSize}
                stroke={isZero ? 'rgba(56, 189, 248, 0.5)' : 'rgba(148, 163, 184, 0.14)'}
                strokeWidth={isZero ? 1.4 : 1}
                strokeDasharray={isZero ? undefined : '3,3'}
              />
              <line
                x1={offsetX} y1={py} x2={offsetX + plotSize} y2={py}
                stroke={isZero ? 'rgba(56, 189, 248, 0.5)' : 'rgba(148, 163, 184, 0.14)'}
                strokeWidth={isZero ? 1.4 : 1}
                strokeDasharray={isZero ? undefined : '3,3'}
              />
              <text x={px} y={offsetY + plotSize + 12} fill="#64748b" fontSize="8.5" textAnchor="middle">{v}</text>
              <text x={offsetX - 5} y={py + 3} fill="#64748b" fontSize="8.5" textAnchor="end">{v}</text>
            </g>
          );
        })}

        {/* Axis labels */}
        <text x={offsetX + plotSize - 2} y={toPxY(0) - 4} fill="#38bdf8" fontSize="8.5" textAnchor="end">+X(m)</text>
        <text x={toPxX(0) + 4} y={offsetY + 10} fill="#38bdf8" fontSize="8.5">+Y(m)</text>

        <g clipPath="url(#uwbPlotClip)">
          {/* Downlinked anchors from 0xFD 0x09 */}
          {anchors.map((a, idx) => {
            const ax = toPxX(a.xM);
            const ay = toPxY(a.yM);
            const slot = a.slot ?? idx;
            const online = (onlineMask & (1 << slot)) !== 0;
            return (
              <g key={`anc-${a.id}-${slot}`}>
                <polygon
                  points={`${ax},${ay - 6.5} ${ax - 5.5},${ay + 4.5} ${ax + 5.5},${ay + 4.5}`}
                  fill={online ? '#f59e0b' : '#475569'}
                  stroke="#0f172a"
                  strokeWidth="1"
                />
                <text x={ax + 7} y={ay + 3} fill={online ? '#fde68a' : '#64748b'} fontSize="8.5" fontWeight="600">
                  a{a.id} ({a.xM.toFixed(2)},{a.yM.toFixed(2)})
                </text>
              </g>
            );
          })}

          {/* Trajectory trail (~200 pts) */}
          {trail.length >= 2 && (
            <polyline
              fill="none"
              stroke="rgba(56, 189, 248, 0.72)"
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={trailPoints}
            />
          )}

          {/* Crosshair projections + RMSE ring + live drone marker */}
          {hasPos && (
            <g>
              <line
                x1={dronePxX} y1={dronePxY} x2={dronePxX} y2={toPxY(0)}
                stroke="rgba(34, 197, 94, 0.35)" strokeWidth="1" strokeDasharray="3,2"
              />
              <line
                x1={dronePxX} y1={dronePxY} x2={toPxX(0)} y2={dronePxY}
                stroke="rgba(34, 197, 94, 0.35)" strokeWidth="1" strokeDasharray="3,2"
              />
              <g transform={`translate(${dronePxX}, ${dronePxY})`}>
                {rmsePx > 0 && (
                  <circle
                    cx="0" cy="0" r={rmsePx}
                    fill={uwbStatus.rmseCm > 25 ? 'rgba(245, 158, 11, 0.16)' : 'rgba(34, 197, 94, 0.14)'}
                    stroke={uwbStatus.rmseCm > 25 ? 'rgba(245, 158, 11, 0.65)' : 'rgba(34, 197, 94, 0.55)'}
                    strokeWidth="1"
                    strokeDasharray="3,2"
                  />
                )}
                <g transform={`rotate(${Number(yawDeg) || 0})`}>
                  <polygon points="0,-8 -5,6 0,3 5,6" fill="#22c55e" stroke="#052e16" strokeWidth="1" />
                </g>
                <text x="9" y="-6" fill="#86efac" fontSize="9" fontWeight="700">
                  ({uwbStatus.xM.toFixed(2)}, {uwbStatus.yM.toFixed(2)})
                </text>
              </g>
            </g>
          )}
        </g>

        {!hasPos && (
          <text x={W / 2} y={H / 2} fill="#94a3b8" fontSize="10.5" textAnchor="middle">
            {uwbStatus?.uartOnline ? `在线未定位 (${uwbStatus.anchorCount} 站 · 建议先跑引导校准)` : '等待 UWB 定位数据…'}
          </text>
        )}
      </svg>
    </div>
  );
}

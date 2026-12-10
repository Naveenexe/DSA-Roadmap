import React, { useState, useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, X, AlertCircle } from 'lucide-react';
import { useApp } from '../../context/AppContext';

let mermaidModulePromise = null;
let renderQueue = Promise.resolve();
let globalRenderSeq = 0;

function getMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then((mod) => mod.default);
  }
  return mermaidModulePromise;
}

function getThemeConfig(theme) {
  const sharedLayout = {
    flowchart: {
      useMaxWidth: false,
      nodeSpacing: 28,
      rankSpacing: 34,
      padding: 10,
      htmlLabels: true
    },
    sequence: {
      useMaxWidth: false,
      actorMargin: 48,
      boxMargin: 8,
      messageMargin: 34
    },
    state: {
      useMaxWidth: false
    }
  };

  if (theme === 'dark') {
    return {
      ...sharedLayout,
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      themeVariables: {
        darkMode: true,
        background: 'transparent',
        fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
        fontSize: '14px',
        primaryColor: '#1B2140',
        primaryTextColor: '#E8EAF6',
        primaryBorderColor: '#A5A6FF',
        secondaryColor: '#12152B',
        secondaryTextColor: '#E8EAF6',
        secondaryBorderColor: '#6B76E8',
        tertiaryColor: '#252B4F',
        tertiaryTextColor: '#E8EAF6',
        tertiaryBorderColor: '#6B76E8',
        lineColor: '#A5A6FF',
        textColor: '#E8EAF6',
        mainBkg: '#1B2140',
        nodeBorder: '#A5A6FF',
        clusterBkg: 'rgba(165, 166, 255, 0.08)',
        clusterBorder: 'rgba(165, 166, 255, 0.35)',
        defaultLinkColor: '#A5A6FF',
        edgeLabelBackground: '#12152B',
        actorBkg: '#1B2140',
        actorBorder: '#A5A6FF',
        actorTextColor: '#E8EAF6',
        actorLineColor: '#9AA3C0',
        signalColor: '#E8EAF6',
        signalTextColor: '#E8EAF6',
        labelBoxBkgColor: '#12152B',
        labelBoxBorderColor: '#A5A6FF',
        labelTextColor: '#E8EAF6',
        noteBkgColor: '#2B3380',
        noteBorderColor: '#A5A6FF',
        noteTextColor: '#E8EAF6'
      }
    };
  }

  if (theme === 'evening') {
    return {
      ...sharedLayout,
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      themeVariables: {
        darkMode: true,
        background: 'transparent',
        fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
        fontSize: '14px',
        primaryColor: '#35255B',
        primaryTextColor: '#FFF3E8',
        primaryBorderColor: '#FFC38A',
        secondaryColor: '#241B47',
        secondaryTextColor: '#FFF3E8',
        secondaryBorderColor: '#D4806F',
        tertiaryColor: '#4A2F6B',
        tertiaryTextColor: '#FFF3E8',
        tertiaryBorderColor: '#FFC38A',
        lineColor: '#FFC38A',
        textColor: '#FFF3E8',
        mainBkg: '#35255B',
        nodeBorder: '#FFC38A',
        clusterBkg: 'rgba(255, 195, 138, 0.08)',
        clusterBorder: 'rgba(255, 195, 138, 0.35)',
        defaultLinkColor: '#FFC38A',
        edgeLabelBackground: '#241B47',
        actorBkg: '#35255B',
        actorBorder: '#FFC38A',
        actorTextColor: '#FFF3E8',
        actorLineColor: '#D2C4E0',
        signalColor: '#FFF3E8',
        signalTextColor: '#FFF3E8',
        labelBoxBkgColor: '#241B47',
        labelBoxBorderColor: '#FFC38A',
        labelTextColor: '#FFF3E8',
        noteBkgColor: '#5A3F7E',
        noteBorderColor: '#FFC38A',
        noteTextColor: '#FFF3E8'
      }
    };
  }

  // Light (Daylight) mode
  return {
    ...sharedLayout,
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    themeVariables: {
      darkMode: false,
      background: 'transparent',
      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
      fontSize: '14px',
      primaryColor: '#E3E7FB',
      primaryTextColor: '#1E1B4B',
      primaryBorderColor: '#4338CA',
      secondaryColor: '#EAF3FF',
      secondaryTextColor: '#1E1B4B',
      secondaryBorderColor: '#6366F1',
      tertiaryColor: '#FFFFFF',
      tertiaryTextColor: '#1E1B4B',
      tertiaryBorderColor: '#9FA6EE',
      lineColor: '#4338CA',
      textColor: '#1E1B4B',
      mainBkg: '#E3E7FB',
      nodeBorder: '#4338CA',
      clusterBkg: 'rgba(67, 56, 202, 0.06)',
      clusterBorder: 'rgba(67, 56, 202, 0.25)',
      defaultLinkColor: '#4338CA',
      edgeLabelBackground: '#F5F7FF',
      actorBkg: '#E3E7FB',
      actorBorder: '#4338CA',
      actorTextColor: '#1E1B4B',
      actorLineColor: '#4B5575',
      signalColor: '#1E1B4B',
      signalTextColor: '#1E1B4B',
      labelBoxBkgColor: '#FFFFFF',
      labelBoxBorderColor: '#4338CA',
      labelTextColor: '#1E1B4B',
      noteBkgColor: '#FDE8A8',
      noteBorderColor: '#D97706',
      noteTextColor: '#1E1B4B'
    }
  };
}

export default function MermaidDiagram({ code }) {
  const { theme } = useApp();
  const uid = useId().replace(/:/g, '');
  const [svgHtml, setSvgHtml] = useState('');
  const [svgDims, setSvgDims] = useState(null);
  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'error'
  const [enlarged, setEnlarged] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');

    const job = renderQueue.then(async () => {
      if (cancelled) return;
      const renderId = `sd-mmd-${uid}-${++globalRenderSeq}`;
      try {
        const mermaid = await getMermaid();
        mermaid.initialize(getThemeConfig(theme));
        await mermaid.parse(code);
        const result = await mermaid.render(renderId, code);
        if (!cancelled) {
          const rawSvg = result?.svg || '';
          let dims = null;
          const vbMatch = /viewBox="[^"]*?\s+([\d.]+)\s+([\d.]+)"/i.exec(rawSvg);
          if (vbMatch) {
            const vbW = Math.ceil(parseFloat(vbMatch[1]));
            const vbH = Math.ceil(parseFloat(vbMatch[2]));
            if (vbW > 0 && vbH > 0) dims = { vbW, vbH };
          }
          setSvgDims(dims);
          setSvgHtml(rawSvg);
          setStatus(rawSvg ? 'ready' : 'error');
        }
      } catch (err) {
        console.error('Diagram render failed:', err);
        if (!cancelled) {
          setSvgHtml('');
          setStatus('error');
        }
      } finally {
        const stray = document.getElementById(renderId);
        if (stray && stray.parentNode === document.body) {
          stray.remove();
        }
        const strayWrap = document.getElementById(`d${renderId}`);
        if (strayWrap && strayWrap.parentNode === document.body) {
          strayWrap.remove();
        }
      }
    });

    renderQueue = job.catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [code, theme, uid]);

  useEffect(() => {
    if (!enlarged) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setEnlarged(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enlarged]);

  if (status === 'loading') {
    return (
      <div className="sd-diagram-card sd-diagram-loading" role="status" aria-label="Loading diagram">
        <div className="skeleton sd-diagram-skeleton" />
        <span className="sd-diagram-status-text">Rendering diagram...</span>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="sd-diagram-card sd-diagram-error" role="status">
        <AlertCircle size={18} />
        <span>Diagram unavailable</span>
      </div>
    );
  }

  const frameStyle = svgDims
    ? {
        '--sd-vb-w': `${svgDims.vbW}px`,
        '--sd-min-w': `${Math.round(svgDims.vbW * 0.78)}px`
      }
    : undefined;

  return (
    <>
      <div className="sd-diagram-card">
        <button
          type="button"
          className="sd-diagram-trigger"
          onClick={() => setEnlarged(true)}
          aria-label="Enlarge diagram"
        >
          <div
            className="sd-diagram-frame"
            style={frameStyle}
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
          <span className="sd-diagram-zoom-hint">
            <Maximize2 size={13} />
            <span>Tap to enlarge</span>
          </span>
        </button>
      </div>

      {enlarged &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="sd-diagram-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setEnlarged(false);
            }}
          >
            <div
              className="sd-diagram-modal-card"
              role="dialog"
              aria-modal="true"
              aria-label="Enlarged diagram"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sd-diagram-modal-header">
                <span className="sd-diagram-modal-title">Architecture Diagram</span>
                <button
                  type="button"
                  onClick={() => setEnlarged(false)}
                  className="icon-circle-btn sd-diagram-modal-close"
                  aria-label="Close"
                >
                  <X size={18} />
                </button>
              </div>
              <div
                className="sd-diagram-modal-body"
                style={frameStyle}
                dangerouslySetInnerHTML={{ __html: svgHtml }}
              />
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

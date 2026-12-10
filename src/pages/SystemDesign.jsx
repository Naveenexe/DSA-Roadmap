import React, { useState, useEffect, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Layers, List, ArrowLeft, ArrowRight } from 'lucide-react';
import { useApp } from '../context/AppContext';
import TopicSidebar from '../components/system-design/TopicSidebar';
import ModuleReader from '../components/system-design/ModuleReader';
import {
  fetchSystemDesignIndex,
  loadSdReadSet,
  saveSdReadSet
} from '../components/system-design/sdStorage';
import '../system-design.css';

export default function SystemDesign() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const { user } = useApp();

  const [stages, setStages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [mobileTopicsOpen, setMobileTopicsOpen] = useState(false);
  const [readSlugs, setReadSlugs] = useState(() => loadSdReadSet(user));

  useEffect(() => {
    setReadSlugs(loadSdReadSet(user));
  }, [user?.username]);

  useEffect(() => {
    let active = true;
    fetchSystemDesignIndex()
      .then((data) => {
        if (!active) return;
        setStages(Array.isArray(data?.stages) ? data.stages : []);
        setLoadError('');
      })
      .catch((err) => {
        console.error('Failed to load System Design index:', err);
        if (active) setLoadError('Could not load System Design curriculum index.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Flatten modules in index order along with parent stage info
  const { orderedModules, moduleBySlug, readyModules } = useMemo(() => {
    const ordered = [];
    const bySlug = new Map();
    stages.forEach((stage) => {
      (stage.modules || []).forEach((mod) => {
        const entry = {
          ...mod,
          stageNumber: stage.stage,
          stageTitle: stage.title
        };
        ordered.push(entry);
        bySlug.set(mod.slug, entry);
      });
    });
    return {
      orderedModules: ordered,
      moduleBySlug: bySlug,
      readyModules: ordered.filter((m) => m.status === 'ready')
    };
  }, [stages]);

  // Unknown or non-ready slug redirects to /system-design (SRS 4.1 Section 3)
  useEffect(() => {
    if (loading || loadError || stages.length === 0) return;
    if (slug) {
      const found = moduleBySlug.get(slug);
      if (!found || found.status === 'coming-soon') {
        navigate('/system-design', { replace: true });
      }
    }
  }, [slug, loading, loadError, stages.length, moduleBySlug, navigate]);

  const activeModule = useMemo(() => {
    if (!slug) return null;
    const found = moduleBySlug.get(slug);
    if (!found || found.status === 'coming-soon') return null;
    return found;
  }, [slug, moduleBySlug]);

  const { prevModule, nextModule } = useMemo(() => {
    if (!activeModule) return { prevModule: null, nextModule: null };
    const idx = readyModules.findIndex((m) => m.slug === activeModule.slug);
    return {
      prevModule: idx > 0 ? readyModules[idx - 1] : null,
      nextModule: idx >= 0 && idx < readyModules.length - 1 ? readyModules[idx + 1] : null
    };
  }, [activeModule, readyModules]);

  const handleToggleRead = (targetSlug) => {
    if (!targetSlug) return;
    setReadSlugs((prev) => {
      const next = new Set(prev);
      if (next.has(targetSlug)) {
        next.delete(targetSlug);
      } else {
        next.add(targetSlug);
      }
      saveSdReadSet(user, next);
      return next;
    });
  };

  // Scroll to top smoothly when navigating between modules
  useEffect(() => {
    if (slug) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [slug]);

  const firstReadyModule = readyModules[0] || null;
  const totalReady = readyModules.length;
  const readCount = readyModules.filter((m) => readSlugs.has(m.slug)).length;

  // Lock page scroll while mobile topics sheet is open
  useEffect(() => {
    if (!mobileTopicsOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [mobileTopicsOpen]);

  return (
    <div className="sd-page-root">
      {/* Top Bar / Mobile Topics Trigger */}
      <div className="glass-card sd-top-header">
        <div className="sd-top-header-left">
          <Link to="/" className="btn-secondary sd-back-home-btn">
            <ArrowLeft size={16} />
            <span>Home</span>
          </Link>
          <div className="sd-header-title-wrap">
            <div className="sd-header-eyebrow">
              <Layers size={14} />
              <span>System Design</span>
              {!loading && totalReady > 0 && (
                <span className="sd-header-pill">
                  {readCount} / {totalReady} read
                </span>
              )}
            </div>
            <h1 className="sd-header-title">
              {activeModule ? activeModule.title : 'System Design Curriculum'}
            </h1>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setMobileTopicsOpen(true)}
          className="btn-primary sd-mobile-topics-btn"
        >
          <List size={16} />
          <span>Topics ({orderedModules.length})</span>
        </button>
      </div>

      {/* Main Split Shell */}
      <div className="sd-workspace-grid">
        {/* Desktop Topic List Sidebar */}
        <aside className="glass-card sd-desktop-sidebar" aria-label="System Design Topics">
          {loading ? (
            <div className="skeleton" style={{ height: '420px' }} />
          ) : (
            <TopicSidebar
              stages={stages}
              activeSlug={activeModule?.slug || null}
              readSlugs={readSlugs}
            />
          )}
        </aside>

        {/* Center Content Area */}
        <section className="glass-card sd-reader-card">
          {loading ? (
            <div className="skeleton" style={{ height: '380px' }} />
          ) : loadError ? (
            <div className="sd-empty-state">
              <h2>Unable to load topics</h2>
              <p>{loadError}</p>
            </div>
          ) : activeModule ? (
            <ModuleReader
              module={activeModule}
              isRead={readSlugs.has(activeModule.slug)}
              onToggleRead={() => handleToggleRead(activeModule.slug)}
              prevModule={prevModule}
              nextModule={nextModule}
            />
          ) : (
            <div className="sd-overview-pane">
              <div className="sd-overview-badge">
                {stages.length} Stages · {totalReady} Ready Modules
              </div>
              <h2 className="sd-overview-heading">
                Learn System Design step by step
              </h2>
              <p className="sd-overview-copy">
                Select any topic from the {stages.length} stages on the left (or tap <strong>Topics</strong> on mobile) to open a module. Written for Java &amp; Spring Boot engineers scaling from single-node APIs to distributed systems.
              </p>

              {firstReadyModule && (
                <div>
                  <Link
                    to={`/system-design/${firstReadyModule.slug}`}
                    className="btn-primary"
                  >
                    <span>Start with {firstReadyModule.title}</span>
                    <ArrowRight size={16} />
                  </Link>
                </div>
              )}

              <div className="sd-stage-summary-grid">
                {stages.map((st) => {
                  const mods = st.modules || [];
                  const firstReady = mods.find((m) => m.status === 'ready');
                  return (
                    <div key={st.stage} className="glass-inner-block sd-stage-summary-card">
                      <div className="sd-stage-summary-title">{st.title}</div>
                      <div className="sd-stage-summary-count">
                        {mods.length} {mods.length === 1 ? 'module' : 'modules'}
                      </div>
                      {firstReady && (
                        <Link
                          to={`/system-design/${firstReady.slug}`}
                          className="sd-stage-summary-link"
                        >
                          <span>Start: {firstReady.title}</span>
                          <ArrowRight size={13} />
                        </Link>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Mobile Topics Drawer */}
      {mobileTopicsOpen && (
        <div
          className="sd-mobile-drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileTopicsOpen(false);
          }}
        >
          <div className="sd-mobile-drawer-sheet" role="dialog" aria-modal="true" aria-label="Topics">
            <TopicSidebar
              stages={stages}
              activeSlug={activeModule?.slug || null}
              readSlugs={readSlugs}
              onSelectModule={() => setMobileTopicsOpen(false)}
              onCloseMobile={() => setMobileTopicsOpen(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

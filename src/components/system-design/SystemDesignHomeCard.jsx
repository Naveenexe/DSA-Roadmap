import React, { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Layers, ArrowRight } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { fetchSystemDesignIndex, loadSdReadSet } from './sdStorage';
import '../../system-design.css';

export default function SystemDesignHomeCard() {
  const { user } = useApp();
  const [stages, setStages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readSlugs, setReadSlugs] = useState(() => loadSdReadSet(user));

  useEffect(() => {
    setReadSlugs(loadSdReadSet(user));
  }, [user?.username]);

  useEffect(() => {
    let active = true;
    fetchSystemDesignIndex()
      .then((data) => {
        if (active) {
          setStages(Array.isArray(data?.stages) ? data.stages : []);
        }
      })
      .catch((err) => {
        console.error('SystemDesignHomeCard index error:', err);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const { readyCount, readReadyCount, stageCount } = useMemo(() => {
    let ready = 0;
    let readReady = 0;
    stages.forEach((stage) => {
      (stage.modules || []).forEach((mod) => {
        if (mod.status === 'ready') {
          ready++;
          if (readSlugs.has(mod.slug)) {
            readReady++;
          }
        }
      });
    });
    return {
      readyCount: ready,
      readReadyCount: readReady,
      stageCount: stages.length
    };
  }, [stages, readSlugs]);

  const progressPct = readyCount > 0 ? Math.round((readReadyCount / readyCount) * 100) : 0;

  return (
    <Link to="/system-design" className="glass-card glass-card-interactive sd-home-card">
      <div className="sd-home-card-left">
        <div className="sd-home-icon-wrap">
          <Layers size={20} />
        </div>
        <div className="sd-home-meta">
          <div className="sd-home-title-row">
            <h3 className="sd-home-title">System Design</h3>
            {!loading && readyCount > 0 && (
              <span className="sd-home-count-badge">
                {readReadyCount} / {readyCount} read
              </span>
            )}
          </div>
          <p className="sd-home-subtitle">
            {loading
              ? 'Loading architecture stages...'
              : `${stageCount} stages · ${readyCount} modules tailored for Java & Spring Boot`}
          </p>
        </div>
      </div>

      <div className="sd-home-card-right">
        <div className="sd-home-progress-wrap" aria-hidden="true">
          <div className="progress-bar-container" style={{ height: '7px' }}>
            <div className="progress-bar-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
        <span className="btn-primary sd-home-cta">
          <span>Open Track</span>
          <ArrowRight size={15} />
        </span>
      </div>
    </Link>
  );
}

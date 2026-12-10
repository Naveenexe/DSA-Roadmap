import React, { useState, useEffect, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertCircle } from 'lucide-react';
import MermaidDiagram from './MermaidDiagram';

const moduleContentCache = new Map();

export default function ModuleReader({ module }) {
  const slug = module?.slug;
  const [markdown, setMarkdown] = useState(() => (slug ? moduleContentCache.get(slug) || '' : ''));
  const [loading, setLoading] = useState(() => Boolean(slug && !moduleContentCache.has(slug)));
  const [error, setError] = useState('');

  useEffect(() => {
    if (!slug) return;
    if (moduleContentCache.has(slug)) {
      setMarkdown(moduleContentCache.get(slug));
      setLoading(false);
      setError('');
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError('');

    fetch(`/data/system-design/modules/${slug}.md`)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Module file unavailable (${res.status})`);
        }
        return res.text();
      })
      .then((text) => {
        moduleContentCache.set(slug, text);
        if (!cancelled) {
          setMarkdown(text);
          setLoading(false);
        }
      })
      .catch((err) => {
        console.error(`Failed to load module "${slug}":`, err);
        if (!cancelled) {
          setError('Unable to load this module right now.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [slug]);

  const markdownComponents = useMemo(
    () => ({
      pre({ node, children }) {
        const firstChild = node?.children?.[0];
        const classList = firstChild?.properties?.className || [];
        const isMermaid =
          firstChild?.tagName === 'code' &&
          Array.isArray(classList) &&
          classList.some((cls) => String(cls).includes('language-mermaid'));

        if (isMermaid) {
          return <>{children}</>;
        }
        return <pre className="sd-code-block">{children}</pre>;
      },
      code({ className, children, ...props }) {
        if (/language-mermaid/.test(className || '')) {
          const codeText = String(children).replace(/\n$/, '');
          return <MermaidDiagram code={codeText} />;
        }
        const isInline = !className;
        return (
          <code className={isInline ? 'sd-inline-code' : className} {...props}>
            {children}
          </code>
        );
      },
      table({ children }) {
        return (
          <div className="sd-table-wrap">
            <table>{children}</table>
          </div>
        );
      }
    }),
    []
  );

  if (!module) return null;

  return (
    <article className="sd-article">
      <header className="sd-article-header">
        <span className="sd-stage-badge">{module.stageTitle}</span>
        <h2 className="sd-module-heading">{module.title}</h2>
      </header>

      {loading ? (
        <div className="sd-reader-loading">
          <div className="skeleton" style={{ height: '28px', width: '42%' }} />
          <div className="skeleton" style={{ height: '84px', width: '100%' }} />
          <div className="skeleton" style={{ height: '180px', width: '100%' }} />
        </div>
      ) : error ? (
        <div className="sd-diagram-error">
          <AlertCircle size={18} />
          <span>{error}</span>
        </div>
      ) : (
        <div className="sd-markdown">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {markdown}
          </ReactMarkdown>
        </div>
      )}
    </article>
  );
}

import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import {
  NotebookPen,
  Plus,
  Search,
  Trash2,
  Check,
  Tag,
  FileText,
  ArrowRight,
  FolderOpen
} from 'lucide-react';

export default function Notes() {
  const {
    topicNotes,
    createTopicNote,
    updateTopicNote,
    deleteTopicNote,
    chapters,
    showToast
  } = useApp();

  // Filter & selection state
  const [selectedTopicFilter, setSelectedTopicFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedNoteId, setSelectedNoteId] = useState(() => {
    return topicNotes.length > 0 ? topicNotes[0].id : null;
  });
  const [isCreating, setIsCreating] = useState(() => topicNotes.length === 0);

  // Create Note form state (Topic -> Title -> Start Writing)
  const [newTopic, setNewTopic] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [createError, setCreateError] = useState('');

  // Active note editor state
  const activeNote = useMemo(() => {
    return topicNotes.find(n => n.id === selectedNoteId) || null;
  }, [topicNotes, selectedNoteId]);

  const [editTopic, setEditTopic] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [saveState, setSaveState] = useState('saved'); // 'saved' | 'saving'
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const editorTextareaRef = useRef(null);
  const titleInputRef = useRef(null);

  // Sync editor fields when selected note changes
  useEffect(() => {
    if (activeNote && !isCreating) {
      setEditTopic(activeNote.topic || '');
      setEditTitle(activeNote.title || '');
      setEditContent(activeNote.content || '');
      setSaveState('saved');
      setConfirmDeleteId(null);
    }
  }, [activeNote?.id, isCreating]);

  // If all notes are deleted or account changes, keep selection valid
  useEffect(() => {
    if (!isCreating && !activeNote) {
      if (topicNotes.length > 0) {
        setSelectedNoteId(topicNotes[0].id);
      } else {
        setIsCreating(true);
      }
    }
  }, [topicNotes, activeNote, isCreating]);

  // Debounced auto-save for active note edits
  useEffect(() => {
    if (isCreating || !activeNote) return;

    const topicUnchanged = editTopic.trim() === (activeNote.topic || '');
    const titleUnchanged = editTitle.trim() === (activeNote.title || '');
    const contentUnchanged = editContent === (activeNote.content || '');

    if (topicUnchanged && titleUnchanged && contentUnchanged) {
      setSaveState('saved');
      return;
    }

    setSaveState('saving');
    const timer = setTimeout(() => {
      updateTopicNote(activeNote.id, {
        topic: editTopic.trim() || activeNote.topic,
        title: editTitle.trim() || activeNote.title,
        content: editContent
      });
      setSaveState('saved');
    }, 350);

    return () => clearTimeout(timer);
  }, [editTopic, editTitle, editContent, activeNote, isCreating, updateTopicNote]);

  // Distinct topics from user's saved notes with counts
  const topicStats = useMemo(() => {
    const map = new Map();
    topicNotes.forEach(note => {
      const t = note.topic || 'General';
      map.set(t, (map.get(t) || 0) + 1);
    });
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  }, [topicNotes]);

  // Topic suggestions combining existing topics + chapter topics
  const suggestedTopics = useMemo(() => {
    const defaults = [
      'Arrays & Hashing',
      'Two Pointers',
      'Sliding Window',
      'Binary Search',
      'Linked List',
      'Trees & Graphs',
      'Dynamic Programming',
      'System Design'
    ];
    const fromChapters = (chapters || []).slice(0, 10).map(c => c.name);
    const existing = topicStats.map(t => t.name);
    const merged = [...new Set([...existing, ...fromChapters, ...defaults])];
    return merged.slice(0, 10);
  }, [topicStats, chapters]);

  // Filtered notes list
  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return topicNotes.filter(note => {
      const matchesTopic =
        selectedTopicFilter === 'all' || note.topic === selectedTopicFilter;
      if (!matchesTopic) return false;
      if (!q) return true;
      return (
        note.title.toLowerCase().includes(q) ||
        note.topic.toLowerCase().includes(q) ||
        (note.content || '').toLowerCase().includes(q)
      );
    });
  }, [topicNotes, selectedTopicFilter, searchQuery]);

  const handleOpenNewNote = () => {
    setIsCreating(true);
    setCreateError('');
    setNewTopic(selectedTopicFilter !== 'all' ? selectedTopicFilter : '');
    setNewTitle('');
    setConfirmDeleteId(null);
  };

  const handleCreateAndWrite = (e) => {
    e.preventDefault();
    const cleanTopic = newTopic.trim();
    const cleanTitle = newTitle.trim();

    if (!cleanTopic) {
      setCreateError('Please enter or select a topic first.');
      return;
    }
    if (!cleanTitle) {
      setCreateError('Please give your note a title before writing.');
      titleInputRef.current?.focus();
      return;
    }

    const created = createTopicNote({
      topic: cleanTopic,
      title: cleanTitle,
      content: ''
    });

    if (created) {
      setCreateError('');
      setSelectedTopicFilter('all');
      setSelectedNoteId(created.id);
      setIsCreating(false);
      setEditTopic(created.topic);
      setEditTitle(created.title);
      setEditContent('');
      showToast('Note created — start writing!', 'success');
      setTimeout(() => {
        editorTextareaRef.current?.focus();
      }, 40);
    }
  };

  const handleSelectNote = (note) => {
    // Flush pending edit if needed before switching
    if (!isCreating && activeNote && (editContent !== activeNote.content || editTitle.trim() !== activeNote.title || editTopic.trim() !== activeNote.topic)) {
      updateTopicNote(activeNote.id, {
        topic: editTopic.trim() || activeNote.topic,
        title: editTitle.trim() || activeNote.title,
        content: editContent
      });
    }
    setIsCreating(false);
    setSelectedNoteId(note.id);
    setConfirmDeleteId(null);
  };

  const handleDeleteNote = (id) => {
    deleteTopicNote(id);
    setConfirmDeleteId(null);
    showToast('Note deleted', 'info');
  };

  const formatTimestamp = (iso) => {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch (_) {
      return '';
    }
  };

  return (
    <div className="notes-page-root" style={{ display: 'flex', flexDirection: 'column', gap: '20px', width: '100%' }}>
      {/* Header Banner */}
      <div
        className="glass-card notes-header-card"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '16px',
          padding: '22px 24px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', minWidth: 0 }}>
          <div
            style={{
              width: 46,
              height: 46,
              borderRadius: '14px',
              background: 'var(--accent-soft)',
              color: 'var(--accent-soft-text)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0
            }}
          >
            <NotebookPen size={22} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h1 style={{ fontSize: 'clamp(1.35rem, 2.5vw, 1.75rem)', fontWeight: 800, color: 'var(--text-color)', margin: 0, letterSpacing: '-0.02em' }}>
                Topic Notes
              </h1>
              <span
                style={{
                  fontSize: '0.76rem',
                  fontFamily: 'var(--font-mono)',
                  fontWeight: 700,
                  padding: '3px 10px',
                  borderRadius: 'var(--radius-pill)',
                  background: 'var(--progress-track)',
                  color: 'var(--text-muted)'
                }}
              >
                {topicNotes.length} {topicNotes.length === 1 ? 'note' : 'notes'} · {topicStats.length} {topicStats.length === 1 ? 'topic' : 'topics'}
              </span>
            </div>
            <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', margin: '2px 0 0 0' }}>
              Create notes for any topic, give each a title, and build your personal study handbook.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleOpenNewNote}
          className="btn-primary notes-new-btn"
          style={{ flexShrink: 0 }}
        >
          <Plus size={18} />
          <span>New Note</span>
        </button>
      </div>

      {/* Main Two-Column Workspace */}
      <div className="notes-workspace-grid">
        {/* LEFT COLUMN: Topic Filter + Saved Notes List */}
        <aside className="glass-card notes-sidebar-card">
          {/* Search Input */}
          <div style={{ position: 'relative' }}>
            <Search
              size={16}
              style={{
                position: 'absolute',
                left: '14px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-muted)',
                pointerEvents: 'none'
              }}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search notes or topics..."
              className="glass-input"
              style={{
                width: '100%',
                paddingLeft: '40px',
                height: '44px'
              }}
            />
          </div>

          {/* Topic Filter Pills */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <span
              style={{
                fontSize: '0.74rem',
                fontWeight: 700,
                color: 'var(--text-muted)',
                textTransform: 'uppercase',
                letterSpacing: '0.07em'
              }}
            >
              Topics
            </span>
            <div className="notes-topic-chips">
              <button
                type="button"
                onClick={() => setSelectedTopicFilter('all')}
                className={`notes-topic-chip ${selectedTopicFilter === 'all' ? 'active' : ''}`}
              >
                <span>All</span>
                <span className="notes-topic-count">{topicNotes.length}</span>
              </button>
              {topicStats.map(t => (
                <button
                  key={t.name}
                  type="button"
                  onClick={() => setSelectedTopicFilter(t.name)}
                  className={`notes-topic-chip ${selectedTopicFilter === t.name ? 'active' : ''}`}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '140px' }}>
                    {t.name}
                  </span>
                  <span className="notes-topic-count">{t.count}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Notes List */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, minHeight: 0 }}>
            <span
              style={{
                fontSize: '0.74rem',
                fontWeight: 700,
                color: 'var(--text-muted)',
                textTransform: 'uppercase',
                letterSpacing: '0.07em'
              }}
            >
              Saved Notes ({filteredNotes.length})
            </span>

            {filteredNotes.length > 0 ? (
              <div className="notes-list-scroll">
                {filteredNotes.map(note => {
                  const isActive = !isCreating && activeNote?.id === note.id;
                  return (
                    <button
                      key={note.id}
                      type="button"
                      onClick={() => handleSelectNote(note)}
                      className={`notes-list-item ${isActive ? 'active' : ''}`}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%' }}>
                        <span
                          className="notes-item-topic-badge"
                          style={{
                            fontSize: '0.7rem',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: 'var(--radius-pill)',
                            background: isActive ? 'transparent' : 'var(--accent-soft)',
                            border: isActive ? '1px solid currentColor' : '1px solid transparent',
                            color: isActive ? 'var(--accent-text)' : 'var(--accent-soft-text)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            maxWidth: '72%'
                          }}
                        >
                          {note.topic}
                        </span>
                        <span style={{ fontSize: '0.7rem', fontFamily: 'var(--font-mono)', opacity: isActive ? 0.85 : 0.65, flexShrink: 0 }}>
                          {formatTimestamp(note.updatedAt)}
                        </span>
                      </div>

                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: '0.94rem',
                          textAlign: 'left',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          width: '100%'
                        }}
                      >
                        {note.title}
                      </div>

                      <div
                        style={{
                          fontSize: '0.78rem',
                          opacity: isActive ? 0.88 : 0.72,
                          textAlign: 'left',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          width: '100%'
                        }}
                      >
                        {note.content?.trim() ? note.content.trim() : 'No content written yet...'}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div
                style={{
                  padding: '24px 12px',
                  textAlign: 'center',
                  borderRadius: 'var(--radius-inner)',
                  background: 'var(--glass-surface)',
                  border: '1px dashed var(--glass-border)',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                <FolderOpen size={24} style={{ color: 'var(--text-muted)', opacity: 0.7 }} />
                <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', margin: 0 }}>
                  {topicNotes.length === 0
                    ? 'No notes yet. Create your first topic note on the right!'
                    : 'No notes match your search or topic filter.'}
                </p>
              </div>
            )}
          </div>
        </aside>

        {/* RIGHT COLUMN: Create Note Flow OR Write/Edit Notes Section */}
        <section className="glass-card notes-editor-card">
          {isCreating ? (
            <form onSubmit={handleCreateAndWrite} style={{ display: 'flex', flexDirection: 'column', gap: '20px', height: '100%' }}>
              <div style={{ borderBottom: '1px solid var(--glass-border)', paddingBottom: '14px' }}>
                <span
                  style={{
                    fontSize: '0.74rem',
                    fontFamily: 'var(--font-mono)',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.08em',
                    color: 'var(--accent)',
                    background: 'var(--accent-soft)',
                    padding: '4px 10px',
                    borderRadius: 'var(--radius-pill)',
                    display: 'inline-block',
                    marginBottom: '10px'
                  }}
                >
                  Create New Note
                </span>
                <h2 style={{ fontSize: '1.35rem', fontWeight: 800, color: 'var(--text-color)', margin: 0 }}>
                  Pick a topic and give your note a title
                </h2>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
                  Once you set a topic and title, your writing workspace will open immediately.
                </p>
              </div>

              {/* 1. Topic */}
              <div>
                <label htmlFor="new-note-topic" className="input-label">
                  1. Topic
                </label>
                <div style={{ position: 'relative' }}>
                  <Tag
                    size={16}
                    style={{
                      position: 'absolute',
                      left: '14px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--text-muted)',
                      pointerEvents: 'none'
                    }}
                  />
                  <input
                    id="new-note-topic"
                    type="text"
                    value={newTopic}
                    onChange={(e) => {
                      setNewTopic(e.target.value);
                      if (createError) setCreateError('');
                    }}
                    placeholder="Type any topic (e.g. Dynamic Programming, System Design, Graphs...)"
                    className="glass-input"
                    style={{ width: '100%', paddingLeft: '40px', height: '48px' }}
                    autoFocus
                  />
                </div>

                {/* Quick Topic Suggestions */}
                <div style={{ marginTop: '10px', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {suggestedTopics.map(topic => (
                    <button
                      key={topic}
                      type="button"
                      onClick={() => {
                        setNewTopic(topic);
                        if (createError) setCreateError('');
                      }}
                      className={`notes-suggestion-pill ${newTopic.trim() === topic ? 'active' : ''}`}
                    >
                      {topic}
                    </button>
                  ))}
                </div>
              </div>

              {/* 2. Note Title */}
              <div>
                <label htmlFor="new-note-title" className="input-label">
                  2. Note Title
                </label>
                <div style={{ position: 'relative' }}>
                  <FileText
                    size={16}
                    style={{
                      position: 'absolute',
                      left: '14px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--text-muted)',
                      pointerEvents: 'none'
                    }}
                  />
                  <input
                    id="new-note-title"
                    ref={titleInputRef}
                    type="text"
                    value={newTitle}
                    onChange={(e) => {
                      setNewTitle(e.target.value);
                      if (createError) setCreateError('');
                    }}
                    placeholder="Give your note a clear title (e.g. Kadane's Algorithm Intuition)"
                    className="glass-input"
                    style={{ width: '100%', paddingLeft: '40px', height: '48px' }}
                  />
                </div>
              </div>

              {createError && (
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: 'var(--radius-inner)',
                    background: 'var(--revisit-bg)',
                    color: 'var(--revisit-color)',
                    fontSize: '0.85rem',
                    fontWeight: 600
                  }}
                >
                  {createError}
                </div>
              )}

              {/* Actions */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginTop: '4px' }}>
                <button type="submit" className="btn-primary" style={{ minHeight: '48px', padding: '0 24px' }}>
                  <span>Create &amp; Write Notes</span>
                  <ArrowRight size={16} />
                </button>

                {topicNotes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsCreating(false);
                      if (!selectedNoteId && topicNotes[0]) {
                        setSelectedNoteId(topicNotes[0].id);
                      }
                    }}
                    className="btn-secondary"
                    style={{ minHeight: '48px' }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          ) : activeNote ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%' }}>
              {/* Top Editor Metadata Row */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '12px',
                  borderBottom: '1px solid var(--glass-border)',
                  paddingBottom: '14px'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: 1, minWidth: '200px' }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Tag size={14} style={{ color: 'var(--accent)' }} />
                    <input
                      type="text"
                      aria-label="Note topic"
                      value={editTopic}
                      onChange={(e) => setEditTopic(e.target.value)}
                      className="notes-inline-topic-input"
                      placeholder="Topic"
                    />
                  </div>
                  <span
                    style={{
                      fontSize: '0.75rem',
                      fontWeight: 700,
                      color: saveState === 'saved' ? '#10B981' : 'var(--revisit-color)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '4px 10px',
                      borderRadius: 'var(--radius-pill)',
                      background: saveState === 'saved' ? 'rgba(16, 185, 129, 0.12)' : 'var(--revisit-bg)'
                    }}
                  >
                    {saveState === 'saved' ? <Check size={13} /> : null}
                    <span>{saveState === 'saved' ? 'Saved' : 'Saving...'}</span>
                  </span>
                </div>

                {/* Delete Controls */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {confirmDeleteId === activeNote.id ? (
                    <>
                      <button
                        type="button"
                        onClick={() => handleDeleteNote(activeNote.id)}
                        style={{
                          padding: '8px 14px',
                          minHeight: '38px',
                          borderRadius: 'var(--radius-pill)',
                          background: '#EF4444',
                          color: '#FFFFFF',
                          fontWeight: 700,
                          fontSize: '0.82rem'
                        }}
                      >
                        Confirm Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="btn-secondary"
                        style={{ minHeight: '38px', padding: '6px 12px', fontSize: '0.82rem' }}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(activeNote.id)}
                      className="btn-secondary"
                      style={{ minHeight: '38px', padding: '6px 12px', fontSize: '0.82rem', color: '#EF4444' }}
                      aria-label="Delete note"
                    >
                      <Trash2 size={15} />
                      <span>Delete</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Editable Title */}
              <div>
                <label htmlFor="active-note-title" className="input-label">
                  Title
                </label>
                <input
                  id="active-note-title"
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  placeholder="Note title..."
                  className="glass-input notes-title-input"
                />
              </div>

              {/* Writing Workspace */}
              <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: '280px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label htmlFor="active-note-body" className="input-label" style={{ margin: 0 }}>
                    Notes
                  </label>
                  <span style={{ fontSize: '0.75rem', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                    {editContent.length} chars
                  </span>
                </div>
                <textarea
                  id="active-note-body"
                  ref={editorTextareaRef}
                  value={editContent}
                  onChange={(e) => setEditContent(e.target.value)}
                  placeholder="Write your notes, key patterns, edge cases, complexity takeaways, or code snippets here..."
                  className="glass-input notes-body-textarea"
                />
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

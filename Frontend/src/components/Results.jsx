import React, { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';

function isValidHttpUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function cleanTrailingUrlPunctuation(rawUrl) {
  let url = rawUrl;
  while (/[.,;:!?)]$/.test(url)) {
    if (url.endsWith(')')) {
      const openCount = (url.match(/\(/g) || []).length;
      const closeCount = (url.match(/\)/g) || []).length;
      if (closeCount <= openCount) break;
    }
    url = url.slice(0, -1);
  }
  return url;
}

function extractUrlsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/https?:\/\/[^\s<>"'`\]]+/g) || [];
  const valid = [];
  for (const raw of matches) {
    const cleaned = cleanTrailingUrlPunctuation(raw);
    if (isValidHttpUrl(cleaned) && !valid.includes(cleaned)) {
      valid.push(cleaned);
    }
  }
  return valid;
}

function extractReportSourceUrls(report, readerText, searchText) {
  const sourcesMatch = (report || '').match(
    /(?:^|\n)#{1,3}\s*Sources\b[\s\S]*$/i
  );
  const prioritized = extractUrlsFromText(sourcesMatch ? sourcesMatch[0] : '');
  const fallback = [
    ...extractUrlsFromText(report),
    ...extractUrlsFromText(readerText),
    ...extractUrlsFromText(searchText),
  ];
  const combined = [...prioritized];
  for (const url of fallback) {
    if (!combined.includes(url)) {
      combined.push(url);
    }
  }
  return combined;
}

function stripInlineMarkdown(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~]+/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

function slugify(text) {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
  return base || 'section';
}

function createSlugger() {
  const counts = new Map();
  return (text) => {
    const base = slugify(text);
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen + 1}`;
  };
}

function extractHeadings(markdown) {
  if (!markdown) return [];
  const lines = markdown.split('\n');
  const nextSlug = createSlugger();
  const headings = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const match = line.match(/^\s*(#{1,3})\s+(.+?)\s*#*$/);
    if (!match) continue;

    const level = match[1].length;
    const text = stripInlineMarkdown(match[2]);
    if (!text) continue;

    headings.push({
      id: nextSlug(text),
      text,
      level,
    });
  }

  return headings;
}

function getHastText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value || '';
  if (Array.isArray(node.children)) {
    return node.children.map(getHastText).join('');
  }
  return '';
}

function rehypeHeadingIds() {
  return (tree) => {
    const nextSlug = createSlugger();
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (
        node.type === 'element' &&
        (node.tagName === 'h1' || node.tagName === 'h2' || node.tagName === 'h3')
      ) {
        const text = getHastText(node).trim();
        if (text) {
          node.properties = {
            ...(node.properties || {}),
            id: nextSlug(text),
          };
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}

function normalizeMarkdown(raw, sourceUrls) {
  if (!raw || typeof raw !== 'string') return '';

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const normalized = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];

    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      normalized.push(line);
      continue;
    }

    if (inFence) {
      normalized.push(line);
      continue;
    }

    // Normalize escaped or variant <br> tags commonly emitted inside LLM tables.
    line = line
      .replace(/&lt;br\s*\/?&gt;/gi, '<br />')
      .replace(/<br\s*\/?>/gi, '<br />');

    // Ensure space after # in headings (e.g. "##Summary" -> "## Summary").
    line = line.replace(/^(\s*#{1,6})([^#\s])/, '$1 $2');

    // Ensure blank line before headings when preceded by content.
    if (
      /^\s*#{1,6}\s+/.test(line) &&
      normalized.length > 0 &&
      normalized[normalized.length - 1].trim() !== ''
    ) {
      normalized.push('');
    }

    // Ensure blank line before GFM table header so remark-gfm always parses it.
    const nextLine = lines[i + 1] || '';
    const isTableHeader =
      line.includes('|') &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(nextLine);
    if (
      isTableHeader &&
      normalized.length > 0 &&
      normalized[normalized.length - 1].trim() !== '' &&
      !normalized[normalized.length - 1].includes('|')
    ) {
      normalized.push('');
    }

    // Linkify standalone numeric citations like [1] when a matching source URL exists.
    if (sourceUrls.length > 0) {
      line = line.replace(
        /(?<!\\)\[(\d{1,2})\](?!\s*[([:])/g,
        (full, numStr) => {
          const idx = Number(numStr) - 1;
          const url = sourceUrls[idx];
          return url && isValidHttpUrl(url) ? `[[${numStr}]](${url})` : full;
        }
      );
    }

    normalized.push(line);
  }

  return normalized.join('\n').trim();
}

function formatReportDate(isoString) {
  const date = isoString ? new Date(isoString) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(safeDate);
}

function renderTextWithLinks(text) {
  if (!text) return null;
  const parts = text.split(/(https?:\/\/[^\s<>"'`\]]+)/g);
  return parts.map((part, index) => {
    if (/^https?:\/\//.test(part)) {
      const cleaned = cleanTrailingUrlPunctuation(part);
      const trailing = part.slice(cleaned.length);
      if (isValidHttpUrl(cleaned)) {
        return (
          <React.Fragment key={index}>
            <a
              href={cleaned}
              target="_blank"
              rel="noopener noreferrer"
              className="raw-link"
            >
              {cleaned}
            </a>
            {trailing}
          </React.Fragment>
        );
      }
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

export default function Results({
  results,
  topic,
  criticScore,
  revisionCount,
  generatedAt,
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const [criticOpen, setCriticOpen] = useState(true);
  const [activeSectionId, setActiveSectionId] = useState('');

  if (!results) return null;

  const displayTopic = results.topic || topic || 'Research Report';
  const displayDate = formatReportDate(results.generated_at || generatedAt);
  const displayScore =
    typeof results.critic_score === 'number'
      ? results.critic_score
      : criticScore;
  const displayRevisions =
    typeof results.revision_count === 'number'
      ? Math.max(0, results.revision_count - 1)
      : revisionCount ?? 0;

  const sourceUrls = useMemo(
    () =>
      extractReportSourceUrls(
        results.writer,
        results.reader,
        results.search
      ),
    [results.writer, results.reader, results.search]
  );

  const normalizedWriter = useMemo(
    () => normalizeMarkdown(results.writer, sourceUrls),
    [results.writer, sourceUrls]
  );

  const normalizedCritic = useMemo(
    () => normalizeMarkdown(results.critic, []),
    [results.critic]
  );

  const headings = useMemo(
    () => extractHeadings(normalizedWriter),
    [normalizedWriter]
  );

  const handleDownload = () => {
    if (!results.writer) return;

    const blob = new Blob([results.writer], {
      type: 'text/markdown;charset=utf-8;',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeSlug = slugify(displayTopic).slice(0, 40);

    link.href = url;
    link.download = `${safeSlug || 'research_report'}_${Date.now()}.md`;

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    URL.revokeObjectURL(url);
  };

  const handleTocClick = (e, id) => {
    e.preventDefault();
    setActiveSectionId(id);
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const markdownComponents = useMemo(
    () => ({
      table: ({ children }) => (
        <div className="markdown-table-wrapper">
          <table>{children}</table>
        </div>
      ),
      pre: ({ children }) => <pre className="markdown-pre">{children}</pre>,
      a: ({ href, children }) => {
        if (!isValidHttpUrl(href)) {
          return <span className="invalid-link">{children}</span>;
        }
        return (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      },
    }),
    []
  );

  const renderMarkdown = (content, withHeadingIds = false) => (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={
        withHeadingIds
          ? [rehypeRaw, [rehypeSanitize, defaultSchema], rehypeHeadingIds]
          : [rehypeRaw, [rehypeSanitize, defaultSchema]]
      }
      components={markdownComponents}
    >
      {content || ''}
    </ReactMarkdown>
  );

  const scorePassed =
    typeof displayScore === 'number' && displayScore >= 7.0;

  return (
    <div className="results-dashboard">
      <div className="divider" />

      {/* Report Dashboard Header */}
      <header className="report-header-card">
        <div className="report-header-top">
          <div className="report-header-info">
            <span className="report-eyebrow">RESEARCH REPORT</span>
            <h2 className="report-title">{displayTopic}</h2>
          </div>

          {results.writer && (
            <button
              type="button"
              className="btn-download"
              onClick={handleDownload}
            >
              ⬇ Download Report (.md)
            </button>
          )}
        </div>

        <div className="report-meta-row">
          <span className="meta-badge">
            Generated: <strong>{displayDate}</strong>
          </span>

          <span
            className={`meta-badge ${
              typeof displayScore === 'number'
                ? scorePassed
                  ? 'meta-badge-pass'
                  : 'meta-badge-warn'
                : ''
            }`}
          >
            Critic Score:{' '}
            <strong>
              {typeof displayScore === 'number'
                ? `${displayScore}/10`
                : 'N/A'}
            </strong>
          </span>

          <span className="meta-badge">
            Revisions: <strong>{displayRevisions}</strong>
          </span>

          {sourceUrls.length > 0 && (
            <span className="meta-badge">
              Sources: <strong>{sourceUrls.length}</strong>
            </span>
          )}
        </div>
      </header>

      {/* Main Report + Table of Contents */}
      {results.writer && (
        <div
          className={`report-layout ${
            headings.length > 0 ? 'has-toc' : 'no-toc'
          }`}
        >
          {headings.length > 0 && (
            <aside className="report-toc" aria-label="Table of Contents">
              <div className="toc-title">Table of Contents</div>
              <nav>
                <ul className="toc-list">
                  {headings.map((item) => (
                    <li
                      key={item.id}
                      className={`toc-item toc-level-${item.level}`}
                    >
                      <a
                        href={`#${item.id}`}
                        className={`toc-link ${
                          activeSectionId === item.id ? 'active' : ''
                        }`}
                        onClick={(e) => handleTocClick(e, item.id)}
                      >
                        {item.text}
                      </a>
                    </li>
                  ))}
                </ul>
              </nav>
            </aside>
          )}

          <article className="report-panel">
            <div className="markdown-body">
              {renderMarkdown(normalizedWriter, true)}
            </div>
          </article>
        </div>
      )}

      {/* Collapsible Supporting & Critic Panels */}
      <div className="collapsible-stack">
        {results.critic && (
          <div className="collapsible-panel panel-critic">
            <button
              type="button"
              className="collapsible-header"
              onClick={() => setCriticOpen((prev) => !prev)}
              aria-expanded={criticOpen}
            >
              <span className="collapsible-title">
                <span>🧐 Critic Feedback</span>
                {typeof displayScore === 'number' && (
                  <span
                    className={`panel-score-pill ${
                      scorePassed ? 'score-pass' : 'score-warn'
                    }`}
                  >
                    {displayScore}/10
                  </span>
                )}
              </span>
              <span className={`expander-arrow ${criticOpen ? 'open' : ''}`}>
                ▼
              </span>
            </button>

            {criticOpen && (
              <div className="collapsible-body">
                <div className="markdown-body">
                  {renderMarkdown(normalizedCritic)}
                </div>
              </div>
            )}
          </div>
        )}

        {results.search && (
          <div className="collapsible-panel">
            <button
              type="button"
              className="collapsible-header"
              onClick={() => setSearchOpen((prev) => !prev)}
              aria-expanded={searchOpen}
            >
              <span className="collapsible-title">
                <span>🔍 Search Results</span>
              </span>
              <span className={`expander-arrow ${searchOpen ? 'open' : ''}`}>
                ▼
              </span>
            </button>

            {searchOpen && (
              <div className="collapsible-body">
                <div className="raw-output">
                  {renderTextWithLinks(results.search)}
                </div>
              </div>
            )}
          </div>
        )}

        {results.reader && (
          <div className="collapsible-panel">
            <button
              type="button"
              className="collapsible-header"
              onClick={() => setReaderOpen((prev) => !prev)}
              aria-expanded={readerOpen}
            >
              <span className="collapsible-title">
                <span>📄 Scraped Content</span>
              </span>
              <span className={`expander-arrow ${readerOpen ? 'open' : ''}`}>
                ▼
              </span>
            </button>

            {readerOpen && (
              <div className="collapsible-body">
                <div className="raw-output">
                  {renderTextWithLinks(results.reader)}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

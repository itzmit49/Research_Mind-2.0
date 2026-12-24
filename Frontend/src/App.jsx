
import React, { useState, useRef, useEffect } from 'react';
import Results from './components/Results';

const API_BASE_URL = (
  import.meta.env.VITE_API_URL || 'http://localhost:8000'
).replace(/\/+$/, '');
const STREAM_API_URL = `${API_BASE_URL}/api/research/stream`;

const INITIAL_AGENT_STATUSES = {
  search: 'Pending',
  read: 'Pending',
  writer: 'Pending',
  critic: 'Pending',
};

const paths = {
  brand: 'M2 5l10-3 10 3-10 4z M2 10l10 4 10-4 M2 15l10 4 10-4 M12 9v10',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM15 15l6 6',
  read: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  writer: 'M4 16L17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1z M15 5l4 4 M13 21h8',
  critic: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8.5 11.5l2.5 2.5 5-5',
  arrow: 'M3 12h18m-7-7 7 7-7 7',
};

function Icon({ name, size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

const steps = [
  {
    key: 'search',
    title: 'Search',
    description: 'Finds relevant sources',
  },
  {
    key: 'read',
    title: 'Read',
    description: 'Extracts key information',
  },
  {
    key: 'writer',
    title: 'Write',
    description: 'Generates a research report',
  },
  {
    key: 'critic',
    title: 'Critique',
    description: 'Evaluates and improves',
  },
];

const STATUS_LABELS = {
  Pending: '○ Pending',
  Processing: '● Processing',
  Revising: '↻ Revising',
  Completed: '✓ Completed',
  Failed: '✕ Failed',
};

function parseSseBlock(block) {
  const lines = block.split('\n');
  let eventName = 'message';
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  const rawData = dataLines.join('\n');
  return {
    eventName,
    payload: JSON.parse(rawData),
  };
}

export default function App() {
  const [topic, setTopic] = useState('');
  const [loading, setLoading] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);
  const [agentStatuses, setAgentStatuses] = useState(INITIAL_AGENT_STATUSES);
  const [revisionCount, setRevisionCount] = useState(0);
  const [criticScore, setCriticScore] = useState(null);
  const [generatedAt, setGeneratedAt] = useState(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [cancelled, setCancelled] = useState(false);

  const abortControllerRef = useRef(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const markActiveAgentsFailed = () => {
    setAgentStatuses((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(next)) {
        if (next[key] === 'Processing' || next[key] === 'Revising') {
          next[key] = 'Failed';
        }
      }
      return next;
    });
  };

  const resetActiveAgentsPending = () => {
    setAgentStatuses((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(next)) {
        if (next[key] === 'Processing' || next[key] === 'Revising') {
          next[key] = 'Pending';
        }
      }
      return next;
    });
  };

  const handleCancel = () => {
    if (!inFlightRef.current) return;
    abortControllerRef.current?.abort();
  };

  const handleSubmit = async (e) => {
    e?.preventDefault();

    if (inFlightRef.current) {
      return;
    }

    const trimmedTopic = topic.trim();

    if (!trimmedTopic) {
      setError('Please enter a research topic first.');
      return;
    }

    inFlightRef.current = true;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setError(null);
    setCancelled(false);
    setResults(null);
    setHasStarted(true);
    setLoading(true);
    setAgentStatuses({ ...INITIAL_AGENT_STATUSES });
    setRevisionCount(0);
    setCriticScore(null);
    setGeneratedAt(null);
    setStatusMessage('Connecting to research pipeline...');

    let receivedFinal = false;
    let streamErrorMessage = null;
    let reader = null;

    const applyStreamEvent = (eventName, payload) => {
      const type = payload.type || eventName;
      const agent = payload.agent;

      if (payload.message) {
        setStatusMessage(payload.message);
      }

      if (typeof payload.critic_score === 'number') {
        setCriticScore(payload.critic_score);
      }

      if (type === 'agent_start') {
        if (agent) {
          setAgentStatuses((prev) => ({
            ...prev,
            ...(agent === 'search' ? { read: 'Pending' } : {}),
            ...(agent === 'writer' && payload.status === 'Revising'
              ? { critic: 'Pending' }
              : {}),
            [agent]: payload.status || 'Processing',
          }));
        }
        if (agent === 'writer' && payload.status === 'Revising') {
          setRevisionCount(payload.revision_count || 1);
        }
      } else if (type === 'retrieval_retry') {
        setAgentStatuses((prev) => ({
          ...prev,
          search: 'Processing',
          read: 'Pending',
        }));
      } else if (type === 'agent_completed') {
        if (agent) {
          setAgentStatuses((prev) => ({
            ...prev,
            [agent]: 'Completed',
          }));
        }
        if (agent === 'writer' && typeof payload.revision_count === 'number') {
          setRevisionCount(Math.max(0, payload.revision_count - 1));
        }
      } else if (type === 'revision') {
        setAgentStatuses((prev) => ({
          ...prev,
          writer: 'Revising',
          critic: 'Pending',
        }));
        if (typeof payload.revision_count === 'number') {
          setRevisionCount(payload.revision_count);
        }
      } else if (type === 'agent_failed') {
        if (agent && agent !== 'pipeline') {
          setAgentStatuses((prev) => ({
            ...prev,
            [agent]: 'Failed',
          }));
        }
        streamErrorMessage = payload.message || 'Agent execution failed.';
      } else if (type === 'final') {
        receivedFinal = true;
        if (typeof payload.revision_count === 'number') {
          setRevisionCount(Math.max(0, payload.revision_count - 1));
        }
        if (payload.result) {
          setGeneratedAt(
            payload.result.generated_at || new Date().toISOString()
          );
          setResults(payload.result);
        }
      } else if (type === 'error') {
        streamErrorMessage = payload.message || 'Research pipeline execution failed.';
        throw new Error(streamErrorMessage);
      }
    };

    try {
      const response = await fetch(STREAM_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ topic: trimmedTopic }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          errorData.detail || `Server error: ${response.status}`
        );
      }

      if (!response.body) {
        throw new Error('Streaming response body is unavailable.');
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();

        if (value) {
          buffer += decoder.decode(value, { stream: !done });
        } else if (done) {
          buffer += decoder.decode();
        }

        // Normalize CRLF without splitting a trailing CR before LF arrives.
        let working = buffer.replace(/\r\n/g, '\n');
        let trailingCr = '';
        if (!done && working.endsWith('\r')) {
          trailingCr = '\r';
          working = working.slice(0, -1);
        } else if (done) {
          working = working.replace(/\r/g, '\n');
        }

        const blocks = working.split('\n\n');
        buffer = done ? '' : (blocks.pop() ?? '') + trailingCr;

        for (const block of blocks) {
          if (!block.trim()) continue;
          const parsed = parseSseBlock(block);
          if (parsed) {
            applyStreamEvent(parsed.eventName, parsed.payload);
          }
        }

        if (done) {
          break;
        }
      }

      if (!receivedFinal) {
        throw new Error(
          streamErrorMessage ||
            'Connection closed before the research pipeline completed.'
        );
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        await reader?.cancel().catch(() => {});
        resetActiveAgentsPending();
        setCancelled(true);
        setStatusMessage('Research cancelled.');
      } else {
        markActiveAgentsFailed();
        setError(
          err.message || 'Unable to connect to the research server.'
        );
      }
    } finally {
      inFlightRef.current = false;
      abortControllerRef.current = null;
      setLoading(false);
    }
  };

  const suggestions = [
    'AI Market',
    'Stock Market',
    'Climate Change',
    'Electric Vehicles',
  ];

  return (
    <div className="app-container">

      {/* Navigation */}
      <nav className="navbar">
        <a href="/" className="brand">
          <span className="brand-icon"><Icon name="brand" size={34} /></span>
          <span>ResearchMind</span>
        </a>

        <div className="nav-links">
          <a href="#research" className="nav-link active">
            Research
          </a>
          <a href="#pipeline" className="nav-link">
            Workflow
          </a>
          <a href="#results" className="nav-link">
            Reports
          </a>
        </div>

        <div className="profile-avatar">R</div>
      </nav>

      {/* Hero */}
      <main>
        <section className="hero" id="research">
          <div className="hero-badge">
            <span className="status-dot" />
            MULTI-AGENT AI RESEARCH SYSTEM
          </div>

          <h1>
            AI <span>Research</span> Assistant
          </h1>

          <p className="hero-sub">
            An intelligent multi-agent system that searches, reads,
            writes, critiques, and refines in-depth research reports.
          </p>

          {/* Research Input */}
          <form className="research-form" onSubmit={handleSubmit}>
            <span className="input-icon"><Icon name="search" size={23} /></span>

            <input
              aria-label="Research topic"
              type="text"
              value={topic}
              onChange={(e) => {
                setTopic(e.target.value);
                setError(null);
              }}
              placeholder="Enter a research topic..."
              disabled={loading}
            />

            <button
              aria-label="Start research"
              type="submit"
              className="submit-button"
              disabled={loading}
            >
              {loading ? (
                <span className="spinner" />
              ) : (
                <Icon name="arrow" />
              )}
            </button>
          </form>

          {error && (
            <div className="error-banner" role="alert">
              <span>⚠</span>
              {error}
            </div>
          )}

          {/* Suggested Topics */}
          <div className="suggestions">
            {suggestions.map((item) => (
              <button
                key={item}
                type="button"
                className="suggestion-chip"
                onClick={() => {
                  setTopic(item);
                  setError(null);
                }}
                disabled={loading}
              >
                {item}
              </button>
            ))}
          </div>
        </section>

        {/* Agent Workflow */}
        <section className="pipeline-section" id="pipeline">
          <div className="section-heading">
            <span>HOW IT WORKS</span>
            <h2>Research, powered by AI agents.</h2>
          </div>

          <div className="pipeline">
            {steps.map((step, index) => {
              const status = agentStatuses[step.key] || 'Pending';
              const stepClass =
                status === 'Processing'
                  ? 'step-active'
                  : status === 'Revising'
                    ? 'step-revising'
                    : status === 'Completed'
                      ? 'step-completed'
                      : status === 'Failed'
                        ? 'step-failed'
                        : 'step-pending';

              return (
                <React.Fragment key={step.key}>
                  <div className={`pipeline-step ${stepClass}`}>
                    <div className="step-icon">
                      <Icon name={step.key} size={32} />
                    </div>

                    <h3>{step.title}</h3>
                    <p>{step.description}</p>

                    {hasStarted && (
                      <span className="step-status">
                        {STATUS_LABELS[status] || status}
                      </span>
                    )}
                  </div>

                  {index !== steps.length - 1 && (
                    <div className="pipeline-arrow"><Icon name="arrow" /></div>
                  )}
                </React.Fragment>
              );
            })}
          </div>

          {hasStarted && (
            <div className="pipeline-metrics">
              <span className="metric-pill">
                Revisions: <strong>{revisionCount}</strong>
              </span>
              <span className="metric-pill">
                Critic Score:{' '}
                <strong>
                  {criticScore !== null ? `${criticScore}/10` : 'Pending'}
                </strong>
              </span>
            </div>
          )}

          {loading && (
            <div className="progress-controls">
              <p className="progress-text" role="status">
                {statusMessage ||
                  'Your research is being processed. This may take a few moments...'}
              </p>
              <button
                type="button"
                className="cancel-button"
                onClick={handleCancel}
              >
                Cancel
              </button>
            </div>
          )}

          {cancelled && !loading && (
            <p className="cancelled-text">
              Research cancelled by user.
            </p>
          )}

          {results && !loading && (
            <p className="success-text">
              ✓ Research workflow completed successfully.
            </p>
          )}
        </section>

        {/* Research Results */}
        <section className="results-section" id="results">
          {results && (
            <Results
              results={results}
              topic={topic}
              criticScore={criticScore}
              revisionCount={revisionCount}
              generatedAt={generatedAt}
            />
          )}
        </section>
      </main>

      {/* Footer */}
      <svg className="footer-waves" viewBox="0 0 1440 110" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 4C380 148 960 -42 1440 52V110H0Z" />
        <path fill="currentColor" opacity=".12" d="M0 56C440 -46 920 176 1440 8V110H0Z" />
        <path d="M0 76C550 9 950 160 1440 42V110H0Z" />
        <path fill="none" stroke="currentColor" opacity=".3" d="M0 34C480 176 998 -14 1440 28" />
      </svg>
      <footer className="footer">
        <div className="footer-brand">ResearchMind</div>
        <p>
          Built with LangGraph, LangChain, React & FastAPI
        </p>
        <span>Intelligent research. Better insights.</span>
      </footer>
    </div>
  );
}

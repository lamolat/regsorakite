import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

const API_BASE_URL = 'https://api.kie.ai/api/v1/jobs';
const POLLING_INTERVAL = 5000; // 5 seconds
const USES_PER_KEY = 2;

interface Task {
  id: number;
  prompt: string;
  apiKey: string;
  taskId: string | null;
  status: 'queuing' | 'generating' | 'success' | 'fail';
  videoUrl: string | null;
  error: string | null;
}

const App = () => {
  // Form state
  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState('landscape');
  const [nFrames, setNFrames] = useState('10');
  const [removeWatermark, setRemoveWatermark] = useState(true);
  
  // API Key Management
  const [apiKeys, setApiKeys] = useState<string[]>([]);
  const [apiKeyUsage, setApiKeyUsage] = useState<Map<string, number>>(new Map());
  const [currentApiKeyIndex, setCurrentApiKeyIndex] = useState(0);
  const [fileName, setFileName] = useState('');

  // Task Management
  const [tasks, setTasks] = useState<Task[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const globalError = useRef<string|null>(null);

  const getNextAvailableKey = useCallback(() => {
    if (apiKeys.length === 0) return null;
    let checkedCount = 0;
    let nextIndex = currentApiKeyIndex;
    while (checkedCount < apiKeys.length) {
      const key = apiKeys[nextIndex];
      const usage = apiKeyUsage.get(key) || 0;
      if (usage < USES_PER_KEY) {
        return { key, index: nextIndex };
      }
      nextIndex = (nextIndex + 1) % apiKeys.length;
      checkedCount++;
    }
    return null; // No available keys
  }, [apiKeys, apiKeyUsage, currentApiKeyIndex]);
  
  const totalGenerationsLeft = apiKeys.reduce((acc, key) => {
      const usage = apiKeyUsage.get(key) || 0;
      return acc + (USES_PER_KEY - usage);
  }, 0);


  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      const keys = content.split('\n').map(k => k.trim()).filter(Boolean);
      setApiKeys(keys);
      setApiKeyUsage(new Map(keys.map(k => [k, 0])));
      setCurrentApiKeyIndex(0);
    };
    reader.readAsText(file);
  };

  const handleManualKeyInput = (key: string) => {
      const keys = key.split('\n').map(k => k.trim()).filter(Boolean);
      setApiKeys(keys);
      setApiKeyUsage(new Map(keys.map(k => [k, 0])));
      setCurrentApiKeyIndex(0);
      setFileName('');
  }

  const createTask = async (task: Task) => {
    try {
      const response = await fetch(`${API_BASE_URL}/createTask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${task.apiKey}`,
        },
        body: JSON.stringify({
          model: "sora-2-text-to-video",
          input: {
            prompt: task.prompt,
            aspect_ratio: aspectRatio,
            n_frames: nFrames,
            remove_watermark: removeWatermark,
          },
        }),
      });
      
      const result = await response.json();
      if (result.code !== 200 || !result.data.taskId) {
        throw new Error(result.message || 'Failed to create task.');
      }
      
      setTasks(prev => prev.map(t => t.id === task.id ? { ...t, taskId: result.data.taskId, status: 'generating' } : t));

    } catch (err) {
       handleApiError(task, err instanceof Error ? err.message : 'Unknown error');
    }
  };

  const pollTaskStatus = async (task: Task) => {
    if (!task.taskId) return;
    try {
      const response = await fetch(`${API_BASE_URL}/recordInfo?taskId=${task.taskId}`, {
        headers: { 'Authorization': `Bearer ${task.apiKey}` },
      });
      const result = await response.json();

      if (result.code !== 200) {
        throw new Error(result.message || 'Failed to poll status.');
      }
      
      const taskData = result.data;
      if (taskData.state === 'success') {
        const resultJson = JSON.parse(taskData.resultJson);
        const url = resultJson?.resultUrls?.[0] || null;
        setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: 'success', videoUrl: url } : t));
      } else if (taskData.state === 'fail') {
         setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: 'fail', error: taskData.failMsg || 'Task failed' } : t));
      }
      // Otherwise, keep polling (status is still generating/queuing)
    } catch (err) {
      handleApiError(task, err instanceof Error ? err.message : 'Unknown error');
    }
  };
  
  const handleApiError = (failedTask: Task, errorMessage: string) => {
      // Mark current key as failed by maxing out its usage
      setApiKeyUsage(prev => new Map(prev).set(failedTask.apiKey, USES_PER_KEY));

      // Try to find a new key
      const nextKeyInfo = getNextAvailableKey();

      if (nextKeyInfo) {
          // Retry the task with the new key
          const newApiKey = nextKeyInfo.key;
          setApiKeyUsage(prev => new Map(prev).set(newApiKey, (prev.get(newApiKey) || 0) + 1));
          setCurrentApiKeyIndex((nextKeyInfo.index + 1) % apiKeys.length);

          // FIX: Explicitly type `retriedTask` as `Task` to prevent type inference issues with the `status` property.
          const retriedTask: Task = { ...failedTask, apiKey: newApiKey, taskId: null, status: 'queuing', error: `Retrying after error: ${errorMessage}` };
          setTasks(prev => prev.map(t => t.id === failedTask.id ? retriedTask : t));
          createTask(retriedTask); // Re-initiate task creation
      } else {
          // No more keys, fail the task permanently
          setTasks(prev => prev.map(t => t.id === failedTask.id ? { ...t, status: 'fail', error: 'All API keys failed or are used up.' } : t));
      }
  };
  
  useEffect(() => {
    const interval = setInterval(() => {
      tasks.forEach(task => {
        if (task.taskId && task.status === 'generating') {
          pollTaskStatus(task);
        }
      });
    }, POLLING_INTERVAL);
    return () => clearInterval(interval);
  }, [tasks, getNextAvailableKey]);


  const handleGenerate = () => {
    if (!prompt.trim()) {
      globalError.current = 'Prompt is required.';
      forceUpdate(); // Force a re-render to show the error
      return;
    }
    const keyInfo = getNextAvailableKey();
    if (!keyInfo) {
      globalError.current = 'No available API keys. Please load a .txt file or enter a key with remaining uses.';
      forceUpdate();
      return;
    }
    
    globalError.current = null;
    const { key, index } = keyInfo;

    // Increment usage for the selected key
    setApiKeyUsage(prev => new Map(prev).set(key, (prev.get(key) || 0) + 1));
    // Set the *next* key index for the *next* generation
    setCurrentApiKeyIndex((index + 1) % apiKeys.length);

    const newTask: Task = {
      id: Date.now(),
      prompt,
      apiKey: key,
      taskId: null,
      status: 'queuing',
      videoUrl: null,
      error: null,
    };

    setTasks(prev => [...prev, newTask]);
    createTask(newTask);
  };
  
  // Helper to force re-render for non-state ref updates
  const [, forceUpdate] = React.useReducer(x => x + 1, 0);


  return (
    <div className="app-container">
      <div className="form-section">
        <div className="header">
          <h1>Kite Video Generator</h1>
          <p>Create videos from text prompts using multiple API keys.</p>
        </div>
        
        <div className="form-group">
            <label>API Keys</label>
            <textarea
                className="input"
                rows={3}
                placeholder="Enter API keys, one per line..."
                onChange={(e) => handleManualKeyInput(e.target.value)}
                aria-label="Manual API Key Input"
            />
            <input type="file" id="file-upload" accept=".txt" onChange={handleFileChange} />
            <label htmlFor="file-upload" className="file-input-label">
                {fileName ? `Loaded: ${fileName}` : 'Or Click to Upload .txt File'}
            </label>
        </div>

        <div className="stats-display">
            <div className="stat-item">
                <span>Total Keys</span>
                <p>{apiKeys.length}</p>
            </div>
            <div className="stat-item">
                <span>Generations Left</span>
                <p>{totalGenerationsLeft}</p>
            </div>
        </div>

        <div className="form-group">
          <label htmlFor="prompt">Prompt</label>
          <textarea
            id="prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="A cinematic shot of a raccoon coding..."
            aria-label="Video Prompt"
          />
        </div>

        <div className="options-grid">
            <div className="form-group">
                <label>Aspect Ratio</label>
                <div className="radio-group">
                    <input type="radio" id="landscape" name="aspectRatio" value="landscape" checked={aspectRatio === 'landscape'} onChange={(e) => setAspectRatio(e.target.value)} />
                    <label htmlFor="landscape">Landscape</label>
                    <input type="radio" id="portrait" name="aspectRatio" value="portrait" checked={aspectRatio === 'portrait'} onChange={(e) => setAspectRatio(e.target.value)} />
                    <label htmlFor="portrait">Portrait</label>
                </div>
            </div>
            <div className="form-group">
                <label>Duration</label>
                <div className="radio-group">
                    <input type="radio" id="10s" name="duration" value="10" checked={nFrames === '10'} onChange={(e) => setNFrames(e.target.value)} />
                    <label htmlFor="10s">10s</label>
                    <input type="radio" id="15s" name="duration" value="15" checked={nFrames === '15'} onChange={(e) => setNFrames(e.target.value)} />
                    <label htmlFor="15s">15s</label>
                </div>
            </div>
        </div>
        
        <div className="form-group">
            <div className="checkbox-group">
                 <input type="checkbox" id="watermark" checked={removeWatermark} onChange={(e) => setRemoveWatermark(e.target.checked)} />
                 <label htmlFor="watermark">Remove Watermark</label>
            </div>
        </div>
        
        {globalError.current && <div className="error-message" style={{textAlign: 'left'}}>{globalError.current}</div>}

        <button className="btn" onClick={handleGenerate} disabled={isGenerating}>
          Generate Video
        </button>
      </div>

      <div className="results-wrapper">
        <div className="results-grid">
            {tasks.slice().reverse().map(task => <TaskCard key={task.id} task={task} />)}
        </div>
      </div>
    </div>
  );
};


const TaskCard = ({ task }: { task: Task }) => {

    const handleCopy = () => {
        navigator.clipboard.writeText(task.prompt);
    };

    const handleDownload = async () => {
        if (!task.videoUrl) return;
        try {
            const response = await fetch(task.videoUrl);
            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.style.display = 'none';
            a.href = url;
            const filename = task.videoUrl.split('/').pop()?.split('?')[0] || 'generated-video.mp4';
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            a.remove();
        } catch (err) {
            console.error('Failed to download video.');
        }
    };

    return (
        <div className="task-card">
            <div className="task-prompt">{task.prompt}</div>
            <div className="task-controls">
                <button className="copy-btn" onClick={handleCopy}>Copy Prompt</button>
                <span className={`status-badge ${task.status}`}>{task.status}</span>
            </div>
            <div className="task-result-area">
                {task.status === 'queuing' && <div className="loader"></div>}
                {task.status === 'generating' && <div className="loader"></div>}
                {task.status === 'success' && task.videoUrl && (
                    <div className="video-container">
                        <video src={task.videoUrl} controls autoPlay loop playsInline></video>
                        <button className="btn" onClick={handleDownload}>Download Video</button>
                    </div>
                )}
                 {task.status === 'fail' && <div className="error-message">{task.error}</div>}
                 {task.status === 'success' && !task.videoUrl && <div className="error-message">Video generated, but no URL was found.</div>}
            </div>
        </div>
    );
};

const container = document.getElementById('root');
const root = createRoot(container!);
root.render(<App />);
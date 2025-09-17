const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { AzureOpenAI } = require('openai');
const { v4: uuidv4 } = require('uuid');
const { DefaultAzureCredential, getBearerTokenProvider } = require('@azure/identity');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT;
const MCP_ENDPOINT = process.env.MCP_ENDPOINT;
const LLM_API_ENDPOINT = process.env.LLM_API_ENDPOINT;
const LLM_API_VERSION = process.env.LLM_API_VERSION;

// Load system prompt
let SYSTEM_PROMPT = 'You are a helpful assistant with access to MongoDB database tools. Use the available tools to answer user questions about their data.';
const SYSTEM_PROMPT_PATH = path.join(__dirname, 'system_prompt.md');

function loadSystemPrompt() {
    try {
        if (fs.existsSync(SYSTEM_PROMPT_PATH)) {
            const content = fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
            if (content) {
                SYSTEM_PROMPT = content;
                console.log(`System prompt loaded successfully from: ${SYSTEM_PROMPT_PATH}`);
            }
        } else {
            console.warn(`System prompt file not found at: ${SYSTEM_PROMPT_PATH}`);
        }
    } catch (err) {
        console.error('Error reading system prompt file:', err);
    }
}

// Initial load
loadSystemPrompt();

// LLM deployments cache
let llmDeploymentsCache = null;
let llmDeploymentsCacheTime = 0;
const LLM_CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache

const LLM_DEPLOYMENTS_ENDPOINT = process.env.LLM_DEPLOYMENTS_ENDPOINT;

// Azure credential for token-based auth (uses Managed Identity in Azure, or az login locally)
const azureCredential = new DefaultAzureCredential();

// Token provider for Azure OpenAI authentication (data plane)
const azureADTokenProvider = getBearerTokenProvider(
    azureCredential,
    'https://cognitiveservices.azure.com/.default'
);

// Token scope for Azure Resource Manager (management plane - for listing deployments)
const ARM_TOKEN_SCOPE = 'https://management.azure.com/.default';

// Fetch available LLM deployments from Azure Resource Manager API
async function fetchLLMDeployments() {
    const now = Date.now();
    
    // Return cached data if still valid
    if (llmDeploymentsCache && (now - llmDeploymentsCacheTime) < LLM_CACHE_TTL) {
        return llmDeploymentsCache;
    }
    
    try {
        // Get Azure AD token for Azure Resource Manager (management plane)
        const tokenResponse = await azureCredential.getToken(ARM_TOKEN_SCOPE);
        
        const response = await fetch(LLM_DEPLOYMENTS_ENDPOINT, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${tokenResponse.token}`,
                'Content-Type': 'application/json'
            }
        });
        
        if (!response.ok) {
            throw new Error(`Failed to fetch deployments: ${response.status} ${response.statusText}`);
        }
        
        const data = await response.json();
        llmDeploymentsCache = data;
        llmDeploymentsCacheTime = now;
        
        console.log('Fetched LLM deployments:', data);
        return data;
    } catch (error) {
        console.error('Error fetching LLM deployments:', error.message);
        // Return cached data even if expired, if available
        if (llmDeploymentsCache) {
            console.warn('Using stale cache due to fetch error');
            return llmDeploymentsCache;
        }
        // No cache available, throw the error
        throw error;
    }
}

// Get LLM config by model name
async function getLLMConfig(modelName) {
    const deployments = await fetchLLMDeployments();
    const deployment = deployments?.value?.find(d => d.name === modelName);
    
    if (deployment) {
        return {
            model: deployment.name,
            deployment: deployment.name
        };
    }
    
    // Fallback to using the model name directly
    return {
        model: modelName,
        deployment: modelName
    };
}

// Function to create OpenAI client with Azure AD authentication
function createOpenAIClient() {
    return new AzureOpenAI({
        endpoint: LLM_API_ENDPOINT,
        azureADTokenProvider: azureADTokenProvider,
        apiVersion: LLM_API_VERSION
    });
}

// MCP client setup
let mcpClient = null;
let mcpTransport = null;
let reconnectTimer = null;
const DEFAULT_RECONNECT_DELAY = Number(process.env.MCP_RECONNECT_DELAY_MS || 15000);
let mcpConnectionState = {
    initialized: false,
    connected: false,
    capabilities: null
};

// Session management
const sessions = new Map();
const SESSION_TIMEOUT = 10 * 60 * 1000; // 10 minutes (matches MCP server default)
const MAX_SESSION_HISTORY = 50; // Maximum messages per session

// Session cleanup interval
setInterval(() => {
    const now = Date.now();
    for (const [sessionId, session] of sessions.entries()) {
        if (now - session.lastActivity > SESSION_TIMEOUT) {
            console.log(`Cleaning up expired session: ${sessionId}`);
            sessions.delete(sessionId);
        }
    }
}, 5 * 60 * 1000); // Check every 5 minutes

// Initialize MCP client and transport
function createMCPClient() {
    mcpClient = new Client({
        name: "AndroidAPS-Backend",
        version: "1.0.0"
    });

    console.log(`Creating MCP transport for endpoint: ${MCP_ENDPOINT}`);
    mcpTransport = new StreamableHTTPClientTransport(new URL(MCP_ENDPOINT));
}

// Connect to MCP server with proper session handling
async function connectToMCPServer() {
    try {
        console.log(`Connecting to MCP server: ${MCP_ENDPOINT}`);

        // Always create fresh client and transport to avoid "already started" errors
        await disconnectFromMCPServer();
        mcpClient = null;
        mcpTransport = null;

        createMCPClient();

        // Connect and initialize the session
        await mcpClient.connect(mcpTransport);

        // The transport will handle session initialization automatically
        // and provide us with the session ID through event callbacks

        mcpConnectionState.connected = true;
        mcpConnectionState.initialized = true;

        // Get server capabilities
        try {
            const capabilities = await mcpClient.listTools();
            mcpConnectionState.capabilities = capabilities;
            console.log('MCP connection established successfully!');
            console.log('Available tools:', capabilities.tools?.map(t => t.name) || []);
        } catch (capError) {
            console.warn('Connected but could not list capabilities:', capError.message);
        }

        return true;
    } catch (error) {
        console.error('Failed to connect to MCP server:', error.message);
        mcpConnectionState.connected = false;
        mcpConnectionState.initialized = false;
        return false;
    }
}

// Disconnect from MCP server
async function disconnectFromMCPServer() {
    try {
        if (mcpClient) {
            try {
                await mcpClient.close();
            } catch (closeError) {
                console.warn('Error closing MCP client:', closeError.message);
            }
        }
        if (mcpTransport) {
            try {
                await mcpTransport.close();
            } catch (transportError) {
                console.warn('Error closing MCP transport:', transportError.message);
            }
        }
        mcpConnectionState.connected = false;
        mcpConnectionState.initialized = false;
        mcpClient = null;
        mcpTransport = null;
        console.log('Disconnected from MCP server');
    } catch (error) {
        console.error('Error during MCP disconnect:', error.message);
    }
}

// Setup connection state monitoring
function setupConnectionMonitoring() {
    if (mcpTransport) {
        mcpTransport.onclose = () => {
            console.log('MCP transport connection closed');
            mcpConnectionState.connected = false;
            mcpConnectionState.initialized = false;
            scheduleReconnect('transport closed');
        };

        mcpTransport.onerror = (error) => {
            console.error('MCP transport error:', error);
            mcpConnectionState.connected = false;
            scheduleReconnect('transport error');
        };
    }
}

function scheduleReconnect(reason) {
    if (reconnectTimer) {
        return;
    }

    const delay = Math.max(DEFAULT_RECONNECT_DELAY, 1000);
    console.log(`Scheduling MCP reconnect in ${delay / 1000}s${reason ? ` due to ${reason}` : ''}`);
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        const reconnected = await autoConnectWithRetry();
        if (!reconnected) {
            scheduleReconnect('retry failed');
        }
    }, delay);
}

// Middleware
app.use(cors());
app.use(express.json());

// Session management functions
function createSession() {
    const sessionId = uuidv4();
    const session = {
        id: sessionId,
        createdAt: Date.now(),
        lastActivity: Date.now(),
        messages: []
    };
    sessions.set(sessionId, session);
    console.log(`Created new session: ${sessionId}`);
    return session;
}

function getSession(sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
        session.lastActivity = Date.now();
    }
    return session;
}

function addMessageToSession(sessionId, role, content, metadata = {}) {
    const session = getSession(sessionId);
    if (!session) {
        return false;
    }

    const message = {
        role,
        content,
        timestamp: Date.now(),
        metadata
    };

    session.messages.push(message);
    
    // Limit session history
    if (session.messages.length > MAX_SESSION_HISTORY) {
        session.messages = session.messages.slice(-MAX_SESSION_HISTORY);
    }

    session.lastActivity = Date.now();
    return true;
}

function getSessionHistory(sessionId, maxMessages = 20) {
    const session = getSession(sessionId);
    if (!session) {
        return [];
    }
    
    // Return the last maxMessages messages
    return session.messages.slice(-maxMessages);
}

function deleteSession(sessionId) {
    const deleted = sessions.delete(sessionId);
    if (deleted) {
        console.log(`Deleted session: ${sessionId}`);
    }
    return deleted;
}

function getSessionStats() {
    return {
        totalSessions: sessions.size,
        activeSessions: Array.from(sessions.values()).filter(s => 
            Date.now() - s.lastActivity < SESSION_TIMEOUT
        ).length,
        oldestSession: sessions.size > 0 ? Math.min(...Array.from(sessions.values()).map(s => s.createdAt)) : null,
        newestSession: sessions.size > 0 ? Math.max(...Array.from(sessions.values()).map(s => s.createdAt)) : null
    };
}

// Helper function to extract data from untrusted-user-data tags
function extractFromUntrustedTags(text) {
    const lines = text.split('\n');
    let inDataSection = false;
    const dataLines = [];
    
    for (const line of lines) {
        if (line.includes('<untrusted-user-data-')) {
            // Found opening tag, start collecting data
            inDataSection = true;
            continue;
        }
        if (line.includes('</untrusted-user-data-')) {
            // Found closing tag, stop collecting
            break;
        }
        if (inDataSection) {
            // Collect lines that are in the data section
            const trimmed = line.trim();
            if (trimmed && !trimmed.includes('WARNING') && !trimmed.includes('Use the information')) {
                dataLines.push(trimmed);
            }
        }
    }
    
    return dataLines.join('\n');
}

// Helper function to add human-readable local timestamps to epoch fields
// This prevents LLM arithmetic errors when converting timestamps
// Automatically extracts utcOffset from the data if available
function addLocalTimestamps(data, defaultUtcOffsetMinutes = -300) {
    if (!data) return data;
    
    // Try to extract utcOffset from the data itself
    // NOTE: utcOffset=0 is treated as "not set" (bug in old data) and uses default instead
    const extractOffset = (obj) => {
        if (!obj) return null;
        if (Array.isArray(obj)) {
            // For arrays, find the first item with utcOffset
            for (const item of obj) {
                if (item && typeof item === 'object' && typeof item.utcOffset === 'number' && item.utcOffset !== 0) {
                    return item.utcOffset;
                }
            }
            return null;
        }
        if (typeof obj === 'object' && typeof obj.utcOffset === 'number' && obj.utcOffset !== 0) {
            return obj.utcOffset;
        }
        return null;
    };
    
    // Use offset from data if available, otherwise use default
    const dataOffset = extractOffset(data);
    const utcOffsetMinutes = dataOffset !== null ? dataOffset : defaultUtcOffsetMinutes;
    
    const formatLocalTime = (epochMs, itemOffset = null) => {
        if (!epochMs || typeof epochMs !== 'number') return null;
        // Use item-specific offset if available, otherwise use the general offset
        const offset = itemOffset !== null ? itemOffset : utcOffsetMinutes;
        const localMs = epochMs + (offset * 60000);
        const date = new Date(localMs);
        // Format as ISO with correct offset suffix
        const isoBase = date.toISOString().slice(0, -1); // Remove 'Z'
        const sign = offset >= 0 ? '+' : '-';
        const absOffset = Math.abs(offset);
        const hours = String(Math.floor(absOffset / 60)).padStart(2, '0');
        const mins = String(absOffset % 60).padStart(2, '0');
        return `${isoBase}${sign}${hours}:${mins}`;
    };
    
    const processObject = (obj) => {
        if (!obj || typeof obj !== 'object') return obj;
        if (Array.isArray(obj)) return obj.map(processObject);
        
        const result = { ...obj };
        
        // Get item-specific offset if available (treat 0 as "not set" due to old data bug)
        const itemOffset = typeof result.utcOffset === 'number' && result.utcOffset !== 0 ? result.utcOffset : null;
        
        // Add local time for 'date' field (entries, treatments, devicestatus)
        if (result.date && typeof result.date === 'number' && !result.dateLocal) {
            result.dateLocal = formatLocalTime(result.date, itemOffset);
        }
        
        // Add local time for 'created_at' if it's epoch (some legacy data)
        if (result.created_at && typeof result.created_at === 'number' && !result.created_at_local) {
            result.created_at_local = formatLocalTime(result.created_at, itemOffset);
        }
        
        // Handle samsungHealth nested object
        if (result.samsungHealth && typeof result.samsungHealth === 'object') {
            const sh = result.samsungHealth;
            // Use parent's utcOffset for Samsung Health data if available
            if (sh.startTime && typeof sh.startTime === 'number' && !sh.startTimeLocal) {
                sh.startTimeLocal = formatLocalTime(sh.startTime, itemOffset);
            }
            if (sh.endTime && typeof sh.endTime === 'number' && !sh.endTimeLocal) {
                sh.endTimeLocal = formatLocalTime(sh.endTime, itemOffset);
            }
            // Handle sessions array
            if (sh.sessions && Array.isArray(sh.sessions)) {
                sh.sessions = sh.sessions.map(session => {
                    if (session.startTime && typeof session.startTime === 'number' && !session.startTimeLocal) {
                        session.startTimeLocal = formatLocalTime(session.startTime, itemOffset);
                    }
                    if (session.endTime && typeof session.endTime === 'number' && !session.endTimeLocal) {
                        session.endTimeLocal = formatLocalTime(session.endTime, itemOffset);
                    }
                    return session;
                });
            }
        }
        
        return result;
    };
    
    return processObject(data);
}

// Health check endpoint
app.get('/health', (req, res) => {
    const health = {
        status: 'OK',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        mcp: {
            initialized: mcpConnectionState.initialized,
            connected: mcpConnectionState.connected,
            hasCapabilities: !!mcpConnectionState.capabilities,
            toolCount: mcpConnectionState.capabilities?.tools?.length || 0
        },
        sessions: getSessionStats()
    };

    res.json(health);
});

// Available LLM models endpoint
app.get('/llm-models', async (req, res) => {
    try {
        const deployments = await fetchLLMDeployments();
        
        const models = (deployments?.value || []).map(deployment => ({
            id: deployment.name,
            name: deployment.name,
            deployment: deployment.name,
            modelName: deployment.modelName,
            modelVersion: deployment.modelVersion,
            modelPublisher: deployment.modelPublisher,
            capabilities: deployment.capabilities,
            sku: deployment.sku
        }));

        res.json({
            success: true,
            models: models,
            defaultModel: models.length > 0 ? models[0].id : null
        });
    } catch (error) {
        console.error('Error fetching LLM models:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch available models',
            message: error.message
        });
    }
});

// Dedicated meal dose endpoint - streamlined for quick action
app.post('/meal-dose', async (req, res) => {
    try {
        const { sessionId, lookbackMinutes = 60, llmModel, meal, additionalContext } = req.body;

        // Handle session management
        let currentSessionId = sessionId;
        let session = null;
        
        if (currentSessionId) {
            session = getSession(currentSessionId);
            if (!session) {
                // Create new session if provided one expired
                session = createSession();
                currentSessionId = session.id;
            }
        } else {
            session = createSession();
            currentSessionId = session.id;
        }

        // Construct query based on whether meal data is provided directly
        if (!meal) {
            return res.status(400).json({
                success: false,
                error: 'Missing meal data',
                message: 'Please provide a "meal" object in the request body.'
            });
        }

        let mealDoseQuery = `I am having this meal: ${JSON.stringify(meal)}. Suggest an insulin dose for it.`;
        
        if (additionalContext) {
            mealDoseQuery += `\n\nAdditional context provided by user: ${additionalContext}`;
        }

        // Add to session
        addMessageToSession(currentSessionId, 'user', mealDoseQuery, {
            timestamp: Date.now(),
            quickAction: 'meal-dose',
            lookbackMinutes,
            mealProvided: true
        });

        // Check MCP connection
        if (!mcpConnectionState.connected || !mcpClient) {
            return res.status(503).json({
                success: false,
                error: 'MCP not connected',
                message: 'Database connection not established.',
                sessionId: currentSessionId
            });
        }

        console.log(`Processing meal-dose request (lookback: ${lookbackMinutes} min)`);

        // Get MCP tools
        let mcpTools = mcpConnectionState.capabilities?.tools || [];
        const toolsToKeep = ['connect', 'find', 'count', 'aggregate'];
        mcpTools = mcpTools.filter(tool => toolsToKeep.includes(tool.name));
        const openAITools = convertMCPToolsToOpenAIFormat(mcpTools);

        // Create OpenAI client
        const clientForQuery = createOpenAIClient();
        const llmConfig = await getLLMConfig(llmModel);

        // Build messages with session context
        const sessionHistory = getSessionHistory(currentSessionId, 10);

        let systemPromptWithContext = SYSTEM_PROMPT;
        const userTimezone = req.get('X-User-Timezone');
        if (userTimezone) {
            systemPromptWithContext += `\nTimezone: ${userTimezone}`;
        }

        const messages = [
            { role: 'system', content: systemPromptWithContext }
        ];
        sessionHistory.forEach(msg => {
            messages.push({ role: msg.role, content: msg.content });
        });
        messages.push({ role: 'user', content: mealDoseQuery });

        let iteration = 0;
        const maxIterations = 10;
        const toolCallHistory = [];

        // Tool calling loop
        while (iteration < maxIterations) {
            iteration++;
            
            const completion = await clientForQuery.chat.completions.create({
                model: llmConfig.deployment,
                messages: messages,
                tools: openAITools.length > 0 ? openAITools : undefined,
                tool_choice: 'auto'
            });

            const responseMessage = completion.choices[0].message;
            messages.push(responseMessage);

            if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
                for (const toolCall of responseMessage.tool_calls) {
                    const toolName = toolCall.function.name;
                    const toolArguments = JSON.parse(toolCall.function.arguments);
                    
                    const toolResult = await executeMCPTool(toolName, toolArguments);
                    toolCallHistory.push({
                        tool: toolName,
                        arguments: toolArguments,
                        result: toolResult
                    });

                    messages.push({
                        role: 'tool',
                        tool_call_id: toolCall.id,
                        content: toolResult
                    });
                }
                continue;
            }

            // Final response
            addMessageToSession(currentSessionId, 'assistant', responseMessage.content, {
                timestamp: Date.now(),
                quickAction: 'meal-dose',
                iterations: iteration,
                toolCallsMade: toolCallHistory.length
            });

            return res.json({
                success: true,
                response: responseMessage.content,
                timestamp: new Date().toISOString(),
                sessionId: currentSessionId,
                iterations: iteration,
                toolCallsMade: toolCallHistory.length,
                quickAction: 'meal-dose',
                llmModel: llmModel,
                llmConfig: llmConfig
            });
        }

        // Max iterations reached
        return res.json({
            success: true,
            response: 'Maximum processing steps reached. Please try a simpler query.',
            sessionId: currentSessionId,
            warning: 'Max iterations reached'
        });

    } catch (error) {
        console.error('Meal-dose endpoint error:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: error.message
        });
    }
});

// Correction dose endpoint - streamlined for quick action
app.post('/correction-dose', async (req, res) => {
    try {
        const { sessionId, currentGlucose, llmModel } = req.body;

        let currentSessionId = sessionId;
        let session = null;
        
        if (currentSessionId) {
            session = getSession(currentSessionId);
            if (!session) {
                session = createSession();
                currentSessionId = session.id;
            }
        } else {
            session = createSession();
            currentSessionId = session.id;
        }

        const glucoseInfo = currentGlucose ? `My current glucose is ${currentGlucose} mg/dL. ` : '';
        const correctionQuery = `${glucoseInfo}Calculate a correction dose based on my current glucose reading, target range from my profile, and recent glucose trends. Consider my ISF (insulin sensitivity factor) and any active insulin on board (IOB).`;

        addMessageToSession(currentSessionId, 'user', correctionQuery, {
            timestamp: Date.now(),
            quickAction: 'correction-dose',
            currentGlucose
        });

        if (!mcpConnectionState.connected || !mcpClient) {
            return res.status(503).json({
                success: false,
                error: 'MCP not connected',
                sessionId: currentSessionId
            });
        }

        let mcpTools = mcpConnectionState.capabilities?.tools || [];
        const toolsToKeep = ['connect', 'find', 'count', 'aggregate'];
        mcpTools = mcpTools.filter(tool => toolsToKeep.includes(tool.name));
        const openAITools = convertMCPToolsToOpenAIFormat(mcpTools);

        const clientForQuery = createOpenAIClient();
        const llmConfig = await getLLMConfig(llmModel);

        const sessionHistory = getSessionHistory(currentSessionId, 10);

        let systemPromptWithContext = SYSTEM_PROMPT;
        const userTimezone = req.get('X-User-Timezone');
        if (userTimezone) {
            systemPromptWithContext += `\nTimezone: ${userTimezone}`;
        }

        const messages = [
            { role: 'system', content: systemPromptWithContext }
        ];
        sessionHistory.forEach(msg => {
            messages.push({ role: msg.role, content: msg.content });
        });
        messages.push({ role: 'user', content: correctionQuery });

        let iteration = 0;
        const maxIterations = 10;
        const toolCallHistory = [];

        while (iteration < maxIterations) {
            iteration++;
            
            const completion = await clientForQuery.chat.completions.create({
                model: llmConfig.deployment,
                messages: messages,
                tools: openAITools.length > 0 ? openAITools : undefined,
                tool_choice: 'auto'
            });

            const responseMessage = completion.choices[0].message;
            messages.push(responseMessage);

            if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
                for (const toolCall of responseMessage.tool_calls) {
                    const toolName = toolCall.function.name;
                    const toolArguments = JSON.parse(toolCall.function.arguments);
                    
                    const toolResult = await executeMCPTool(toolName, toolArguments);
                    toolCallHistory.push({ tool: toolName, arguments: toolArguments, result: toolResult });
                    messages.push({ role: 'tool', tool_call_id: toolCall.id, content: toolResult });
                }
                continue;
            }

            addMessageToSession(currentSessionId, 'assistant', responseMessage.content, {
                timestamp: Date.now(),
                quickAction: 'correction-dose',
                iterations: iteration
            });

            return res.json({
                success: true,
                response: responseMessage.content,
                sessionId: currentSessionId,
                quickAction: 'correction-dose',
                iterations: iteration,
                toolCallsMade: toolCallHistory.length
            });
        }

        return res.json({
            success: true,
            response: 'Maximum processing steps reached.',
            sessionId: currentSessionId,
            warning: 'Max iterations reached'
        });

    } catch (error) {
        console.error('Correction-dose endpoint error:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: error.message
        });
    }
});


// Session management endpoints
app.post('/sessions', (req, res) => {
    try {
        const session = createSession();
        res.json({
            success: true,
            sessionId: session.id,
            createdAt: session.createdAt,
            message: 'Session created successfully'
        });
    } catch (error) {
        console.error('Error creating session:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to create session',
            message: error.message
        });
    }
});

app.get('/sessions/:sessionId', (req, res) => {
    try {
        const { sessionId } = req.params;
        const session = getSession(sessionId);
        
        if (!session) {
            return res.status(404).json({
                success: false,
                error: 'Session not found',
                message: `Session ${sessionId} does not exist or has expired`
            });
        }

        res.json({
            success: true,
            session: {
                id: session.id,
                createdAt: session.createdAt,
                lastActivity: session.lastActivity,
                messageCount: session.messages.length,
                messages: session.messages
            }
        });
    } catch (error) {
        console.error('Error retrieving session:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve session',
            message: error.message
        });
    }
});

app.get('/sessions/:sessionId/history', (req, res) => {
    try {
        const { sessionId } = req.params;
        const maxMessages = parseInt(req.query.max) || 20;
        
        const history = getSessionHistory(sessionId, maxMessages);
        
        if (history.length === 0 && !getSession(sessionId)) {
            return res.status(404).json({
                success: false,
                error: 'Session not found',
                message: `Session ${sessionId} does not exist or has expired`
            });
        }

        res.json({
            success: true,
            sessionId,
            messageCount: history.length,
            messages: history
        });
    } catch (error) {
        console.error('Error retrieving session history:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve session history',
            message: error.message
        });
    }
});

app.delete('/sessions/:sessionId', (req, res) => {
    try {
        const { sessionId } = req.params;
        const deleted = deleteSession(sessionId);
        
        if (!deleted) {
            return res.status(404).json({
                success: false,
                error: 'Session not found',
                message: `Session ${sessionId} does not exist`
            });
        }

        res.json({
            success: true,
            message: `Session ${sessionId} deleted successfully`
        });
    } catch (error) {
        console.error('Error deleting session:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete session',
            message: error.message
        });
    }
});

app.get('/sessions', (req, res) => {
    try {
        const stats = getSessionStats();
        res.json({
            success: true,
            stats
        });
    } catch (error) {
        console.error('Error retrieving session stats:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve session statistics',
            message: error.message
        });
    }
});

// Convert MCP tools to OpenAI function format
function convertMCPToolsToOpenAIFormat(mcpTools) {
    if (!mcpTools || !Array.isArray(mcpTools)) {
        return [];
    }

    return mcpTools.map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || `Execute ${tool.name} tool`,
            parameters: tool.inputSchema || {
                type: 'object',
                properties: {},
                required: []
            }
        }
    }));
}

// Execute MCP tool and format response
async function executeMCPTool(toolName, toolArguments) {
    try {
        console.log(`Executing MCP tool: ${toolName} with arguments:`, JSON.stringify(toolArguments, null, 2));
        
        let result;
        try {
            result = await mcpClient.callTool({
                name: toolName,
                arguments: toolArguments
            });
        } catch (callError) {
            const errorMessage = callError.message || '';
            // Check for session/connection errors
            if (errorMessage.includes('session not found') || 
                errorMessage.includes('HTTP 404') ||
                errorMessage.includes('connection') ||
                errorMessage.includes('ECONNREFUSED')) {
                
                console.log(`Encountered MCP error: ${errorMessage}. Attempting to reconnect and retry...`);
                
                // Attempt to reconnect
                const reconnected = await autoConnectWithRetry(2, 1000);
                
                if (reconnected && mcpClient) {
                    console.log('Reconnected successfully, retrying tool execution...');
                    result = await mcpClient.callTool({
                        name: toolName,
                        arguments: toolArguments
                    });
                } else {
                    throw callError;
                }
            } else {
                throw callError;
            }
        }

        // Extract clean data from the result
        let cleanData = result;
        if (result.content && Array.isArray(result.content)) {
            // Try to extract from untrusted tags first
            const dataContent = result.content.find(item => 
                item.type === 'text' && item.text && item.text.includes('<untrusted-user-data-')
            );
            
            if (dataContent) {
                const extractedText = extractFromUntrustedTags(dataContent.text);
                try {
                    cleanData = JSON.parse(extractedText);
                } catch {
                    cleanData = extractedText;
                }
            } else {
                // If no untrusted tags, try to get text content
                const textContent = result.content.find(item => item.type === 'text');
                if (textContent) {
                    cleanData = textContent.text;
                }
            }
        }

        if (cleanData === null || typeof cleanData === 'undefined') {
            return '';
        }

        // Add local timestamps to prevent LLM arithmetic errors
        if (typeof cleanData === 'object') {
            cleanData = addLocalTimestamps(cleanData);
        }

        if (typeof cleanData === 'string') {
            // Try to parse as JSON to add timestamps, then re-stringify
            try {
                const parsed = JSON.parse(cleanData);
                const withTimestamps = addLocalTimestamps(parsed);
                return JSON.stringify(withTimestamps);
            } catch {
                return cleanData;
            }
        }

        if (typeof cleanData === 'object') {
            try {
                return JSON.stringify(cleanData);
            } catch (serializationError) {
                console.warn('Failed to serialize tool result, coercing to string:', serializationError.message);
                return String(cleanData);
            }
        }

        return String(cleanData);
    } catch (error) {
        console.error(`Error executing MCP tool ${toolName}:`, error);
        return JSON.stringify({ error: error.message });
    }
}

// Main query endpoint with tool calling loop
app.post('/query', async (req, res) => {
    try {
        const { query: naturalQuery, sessionId, llmModel } = req.body;

        // Check if natural language query is provided
        if (!naturalQuery) {
            return res.status(400).json({
                error: 'Missing query',
                message: 'Please provide a "query" parameter with your natural language question.'
            });
        }

        // Handle session management
        let currentSessionId = sessionId;
        let session = null;
        
        if (currentSessionId) {
            // Use existing session
            session = getSession(currentSessionId);
            if (!session) {
                return res.status(404).json({
                    error: 'Session not found',
                    message: `Session ${currentSessionId} does not exist or has expired. Please create a new session.`
                });
            }
        } else {
            // Create new session
            session = createSession();
            currentSessionId = session.id;
        }

        // Add user message to session
        addMessageToSession(currentSessionId, 'user', naturalQuery, {
            timestamp: Date.now(),
            userAgent: req.get('User-Agent'),
            ipAddress: req.ip || req.connection.remoteAddress
        });

        // Check if MCP connection is established
        if (!mcpConnectionState.connected || !mcpClient) {
            return res.status(503).json({
                error: 'MCP not connected',
                message: 'MCP connection not established. Server will retry automatically on startup.'
            });
        }

        try {
            console.log('Processing natural language query:', naturalQuery);
            console.log('Using LLM model:', llmModel);

            // Get available MCP tools
            let mcpTools = mcpConnectionState.capabilities?.tools || [];

            // Filter to only keep essential tools
            const toolsToKeep = [
                'connect',
                'find',
                'count',
                'aggregate'
            ];
            mcpTools = mcpTools.filter(tool => toolsToKeep.includes(tool.name));

            const openAITools = convertMCPToolsToOpenAIFormat(mcpTools);

            console.log(`Available MCP tools: ${mcpTools.length}`);
            console.log('Tools:', mcpTools.map(t => t.name).join(', '));

            // Create OpenAI client with selected model
            const clientForQuery = createOpenAIClient();
            const llmConfig = await getLLMConfig(llmModel);

            // Initialize conversation history with session context
            const sessionHistory = getSessionHistory(currentSessionId, 20);
            
            let systemPromptWithContext = SYSTEM_PROMPT;
            const userTimezone = req.get('X-User-Timezone');
            if (userTimezone) {
                systemPromptWithContext += `\nTimezone: ${userTimezone}`;
            }

            const messages = [
                {
                    role: 'system',
                    content: systemPromptWithContext
                }
            ];

            // Add session history to maintain context
            sessionHistory.forEach(msg => {
                messages.push({
                    role: msg.role,
                    content: msg.content
                });
            });

            // Add current user query
            messages.push({
                role: 'user',
                content: naturalQuery
            });

            let iteration = 0;
            const maxIterations = 10; // Prevent infinite loops
            const toolCallHistory = [];

            // Tool calling loop
            while (iteration < maxIterations) {
                iteration++;
                console.log(`\n=== Iteration ${iteration} ===`);

                // Call OpenAI with current messages and available tools
                const completion = await clientForQuery.chat.completions.create({
                    model: llmConfig.deployment,
                    messages: messages,
                    tools: openAITools.length > 0 ? openAITools : undefined,
                    tool_choice: 'auto'
                });

                const responseMessage = completion.choices[0].message;
                console.log('LLM Response:', JSON.stringify(responseMessage, null, 2));

                // Add assistant's response to messages
                messages.push(responseMessage);

                // Check if the LLM wants to call tools
                if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
                    console.log(`LLM requested ${responseMessage.tool_calls.length} tool call(s)`);

                    // Execute all requested tool calls
                    for (const toolCall of responseMessage.tool_calls) {
                        const toolName = toolCall.function.name;
                        const toolArguments = JSON.parse(toolCall.function.arguments);

                        console.log(`\nCalling tool: ${toolName}`);
                        console.log('Arguments:', JSON.stringify(toolArguments, null, 2));

                        // Execute the MCP tool
                        const toolResult = await executeMCPTool(toolName, toolArguments);

                        // Track tool call for response
                        toolCallHistory.push({
                            tool: toolName,
                            arguments: toolArguments,
                            result: toolResult
                        });

                        // Add tool result to messages
                        messages.push({
                            role: 'tool',
                            tool_call_id: toolCall.id,
                            content: toolResult
                        });

                        console.log('Tool result:', toolResult.substring(0, 200) + (toolResult.length > 200 ? '...' : ''));
                    }

                    // Continue the loop to let the LLM process the tool results
                    continue;
                }

                // No tool calls - LLM has provided a final response
                console.log('\n=== LLM provided final response ===');
                
                // Add assistant response to session
                addMessageToSession(currentSessionId, 'assistant', responseMessage.content, {
                    timestamp: Date.now(),
                    iterations: iteration,
                    toolCallsMade: toolCallHistory.length,
                    toolCalls: toolCallHistory
                });
                
                return res.json({
                    success: true,
                    response: responseMessage.content,
                    timestamp: new Date().toISOString(),
                    originalQuery: naturalQuery,
                    sessionId: currentSessionId,
                    iterations: iteration,
                    toolCallsMade: toolCallHistory.length,
                    toolCalls: toolCallHistory,
                    llmModel: llmModel,
                    llmConfig: llmConfig
                });
            }

            // If we hit max iterations, return what we have
            console.warn('Max iterations reached');
            const maxIterationsResponse = 'Maximum iterations reached. The query may require more steps to complete.';
            
            // Add assistant response to session
            addMessageToSession(currentSessionId, 'assistant', maxIterationsResponse, {
                timestamp: Date.now(),
                iterations: iteration,
                toolCallsMade: toolCallHistory.length,
                toolCalls: toolCallHistory,
                warning: 'Max iterations reached'
            });
            
            return res.json({
                success: true,
                response: maxIterationsResponse,
                timestamp: new Date().toISOString(),
                originalQuery: naturalQuery,
                sessionId: currentSessionId,
                iterations: iteration,
                toolCallsMade: toolCallHistory.length,
                toolCalls: toolCallHistory,
                warning: 'Max iterations reached',
                llmModel: llmModel,
                llmConfig: llmConfig
            });

        } catch (mcpError) {
            console.error('Error with MCP operation:', mcpError.message);

            // Check if it's a connection error
            if (mcpError.message?.includes('connection') ||
                mcpError.code === 'ECONNREFUSED') {

                mcpConnectionState.connected = false;
                mcpConnectionState.initialized = false;

                return res.status(503).json({
                    error: 'MCP server connection lost',
                    message: 'Connection to MCP server was lost. Server will automatically retry.',
                    needsReconnection: true
                });
            }

            return res.status(500).json({
                error: 'MCP operation failed',
                message: mcpError.message
            });
        }

    } catch (error) {
        console.error('Query endpoint error:', error);
        res.status(500).json({
            error: 'Internal server error',
            message: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
});

// Automatic connection with retry logic
async function autoConnectWithRetry(maxRetries = 5, retryDelay = 2000) {
    console.log('\n🔄 Starting automatic MCP connection...');
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        console.log(`   Attempt ${attempt}/${maxRetries}...`);
        
        const success = await connectToMCPServer();
        
        if (success) {
            setupConnectionMonitoring();
            console.log('✅ MCP connection established successfully!');
            console.log(`   Tools available: ${mcpConnectionState.capabilities?.tools?.length || 0}`);
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            return true;
        }
        
        if (attempt < maxRetries) {
            const waitTime = retryDelay * attempt; // Exponential backoff
            console.log(`   ⏳ Waiting ${waitTime / 1000}s before retry...`);
            await new Promise(resolve => setTimeout(resolve, waitTime));
        }
    }
    
    console.log('❌ MCP connection failed after all retries');
    console.log('   The server will continue running, but MCP features will be unavailable');
    console.log('   Please ensure the MongoDB MCP server is running');
    scheduleReconnect('initial attempts exhausted');
    return false;
}

// Graceful shutdown
process.on('SIGTERM', async () => {
    console.log('Received SIGTERM, shutting down gracefully...');
    await disconnectFromMCPServer();
    process.exit(0);
});

process.on('SIGINT', async () => {
    console.log('Received SIGINT, shutting down gracefully...');
    await disconnectFromMCPServer();
    process.exit(0);
});

// Start the server
app.listen(PORT, async () => {
    console.log('='.repeat(60));
    console.log(`🚀 Express server is running on port ${PORT}`);
    console.log('='.repeat(60));
    console.log(`📊 Health check:     /health`);
    console.log(`🔍 Query endpoint:   /query`);
    console.log(`🤖 LLM models:       /llm-models`);
    console.log(`🍽️  Quick actions:`);
    console.log(`   POST /meal-dose             - Get meal dose recommendation`);
    console.log(`   POST /correction-dose       - Get correction dose recommendation`);
    console.log(`💬 Session endpoints:`);
    console.log(`   POST /sessions              - Create new session`);
    console.log(`   GET  /sessions              - Get session statistics`);
    console.log(`   GET  /sessions/:id          - Get session details`);
    console.log(`   GET  /sessions/:id/history  - Get session history`);
    console.log(`   DELETE /sessions/:id        - Delete session`);
    console.log('='.repeat(60));
    console.log(`🔗 MCP server target: ${MCP_ENDPOINT}`);
    console.log(`⏰ Session timeout: ${SESSION_TIMEOUT / 1000 / 60} minutes`);
    console.log(`📝 Max session history: ${MAX_SESSION_HISTORY} messages`);
    console.log('='.repeat(60));

    // Attempt automatic MCP connection with retry logic
    setTimeout(async () => {
        await autoConnectWithRetry(5, 2000); // 5 retries, starting with 2 second delay
    }, 1000); // Wait 1 second for everything to initialize
});

module.exports = app;
import { generatePKCE } from "@openauthjs/openauth/pkce";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

// Gemini OAuth2 constants - MUST match CLIProxyAPI exactly
const GEMINI_CLIENT_ID = "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com";
const GEMINI_CLIENT_SECRET = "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";
const GEMINI_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email", 
  "https://www.googleapis.com/auth/userinfo.profile"
];

// Gemini uses Cloud Code Assist endpoint with OAuth, NOT generativelanguage
const GEMINI_CODE_ASSIST_ENDPOINT = "https://cloudcode-pa.googleapis.com";

/**
 * @param {"max" | "console"} mode
 */
async function authorize(mode) {
  const pkce = await generatePKCE();

  const url = new URL(
    `https://${mode === "console" ? "console.anthropic.com" : "claude.ai"}/oauth/authorize`,
    import.meta.url,
  );
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set(
    "redirect_uri",
    "https://console.anthropic.com/oauth/code/callback",
  );
  url.searchParams.set(
    "scope",
    "org:create_api_key user:profile user:inference",
  );
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", pkce.verifier);
  return {
    url: url.toString(),
    verifier: pkce.verifier,
  };
}

/**
 * @param {string} code
 * @param {string} verifier
 */
async function exchange(code, verifier) {
  const splits = code.split("#");
  const result = await fetch("https://console.anthropic.com/v1/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      code: splits[0],
      state: splits[1],
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      redirect_uri: "https://console.anthropic.com/oauth/code/callback",
      code_verifier: verifier,
    }),
  });
  if (!result.ok)
    return {
      type: "failed",
    };
  const json = await result.json();
  return {
    type: "success",
    refresh: json.refresh_token,
    access: json.access_token,
    expires: Date.now() + json.expires_in * 1000,
  };
}

/**
 * Generate Gemini OAuth authorization URL
 * @param {string} projectId - Google Cloud Project ID (optional)
 */
async function authorizeGemini(projectId = "") {
  const pkce = await generatePKCE();
  
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", GEMINI_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", "http://localhost:8085/oauth2callback");
  url.searchParams.set("scope", GEMINI_SCOPES.join(" "));
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", btoa(JSON.stringify({ verifier: pkce.verifier, projectId: projectId || "" })));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  
  return {
    url: url.toString(),
    verifier: pkce.verifier,
    projectId: projectId || ""
  };
}

/**
 * Exchange authorization code for Gemini tokens
 * @param {string} code - Authorization code from callback URL
 * @param {string} state - State parameter containing verifier and project ID
 */
async function exchangeGemini(code, state) {
  try {
    const { verifier, projectId } = JSON.parse(atob(state));
    
    const result = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: GEMINI_CLIENT_ID,
        client_secret: GEMINI_CLIENT_SECRET,
        code: code,
        grant_type: "authorization_code",
        redirect_uri: "http://localhost:8085/oauth2callback",
        code_verifier: verifier,
      }),
    });

    if (!result.ok) {
      const errorText = await result.text();
      return {
        type: "failed",
        error: errorText
      };
    }

    const json = await result.json();
    
    // Get user info
    const userInfoResponse = await fetch("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", {
      headers: {
        "Authorization": `Bearer ${json.access_token}`
      }
    });
    
    const userInfo = userInfoResponse.ok ? await userInfoResponse.json() : {};
    
    // Store project ID with refresh token if provided, otherwise store empty string
    const refreshTokenWithProject = `${json.refresh_token}|${projectId || ""}`;
    
    return {
      type: "success",
      refresh: refreshTokenWithProject,
      access: json.access_token,
      expires: Date.now() + json.expires_in * 1000,
      email: userInfo.email,
      projectId: projectId || ""
    };
  } catch (error) {
    return {
      type: "failed", 
      error: error.message
    };
  }
}

/**
 * Plugin for Google Gemini CLI OAuth authentication
 * This uses OAuth with Cloud Code Assist API, NOT the Generative Language API
 * @type {import('@opencode-ai/plugin').Plugin}
 */
export async function GeminiCLIOAuthPlugin({ client }) {
  return {
    auth: {
      provider: "google",
      async loader(getAuth, provider) {
        const auth = await getAuth();
        if (auth.type === "oauth") {
          // zero out cost for max plan
          for (const model of Object.values(provider.models)) {
            model.cost = {
              input: 0,
              output: 0,
            };
          }
          return {
            apiKey: "",
            /**
             * @param {any} input
             * @param {any} init
             */
            async fetch(input, init) {
              const auth = await getAuth();
              if (auth.type !== "oauth") return fetch(input, init);
              if (!auth.access || auth.expires < Date.now()) {
                // Parse project ID from refresh token (may be empty)
                const [refreshToken, projectId = ""] = auth.refresh.split('|');
                
                const response = await fetch(
                  "https://oauth2.googleapis.com/token",
                  {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/x-www-form-urlencoded",
                    },
                    body: new URLSearchParams({
                      grant_type: "refresh_token",
                      refresh_token: refreshToken,
                      client_id: GEMINI_CLIENT_ID,
                      client_secret: GEMINI_CLIENT_SECRET,
                    }),
                  },
                );
                if (!response.ok) return;
                const json = await response.json();
                await client.auth.set({
                  path: {
                    id: "gemini-cli",
                  },
                  body: {
                    type: "oauth",
                    refresh: `${json.refresh_token}|${projectId}`,
                    access: json.access_token,
                    expires: Date.now() + json.expires_in * 1000,
                  },
                });
                auth.access = json.access_token;
              }
              
              const headers = {
                ...init.headers,
                authorization: `Bearer ${auth.access}`,
              };
              delete headers["x-api-key"];
              
              // Parse project ID from refresh token - format: refreshToken|userProjectId|managedProjectId
              let [, projectId = "", managedProjectId = ""] = (auth.refresh || "").split('|');
              
              // If no project ID, try to get a managed project (for free tier users)
              if (!projectId && !managedProjectId) {
                try {
                  // Try to load Code Assist to check if user has a managed project
                  const loadResponse = await fetch(
                    "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
                    {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${auth.access}`,
                        "User-Agent": "google-api-nodejs-client/9.15.1",
                        "X-Goog-Api-Client": "gl-node/22.17.0",
                        "Client-Metadata": "ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI"
                      },
                      body: JSON.stringify({
                        metadata: {
                          ideType: "IDE_UNSPECIFIED",
                          platform: "PLATFORM_UNSPECIFIED",
                          pluginType: "GEMINI"
                        }
                      })
                    }
                  );
                  
                  if (loadResponse.ok) {
                    const loadData = await loadResponse.json();
                    
                    // If we got a managed project, use it
                    if (loadData.cloudaicompanionProject) {
                      managedProjectId = loadData.cloudaicompanionProject;
                      
                      // Save the managed project for future use
                      const [refreshToken] = (auth.refresh || "").split('|');
                      await client.auth.set({
                        path: { id: "gemini-cli" },
                        body: {
                          type: "oauth",
                          refresh: `${refreshToken}||${managedProjectId}`,
                          access: auth.access,
                          expires: auth.expires,
                        },
                      });
                    } else if (!loadData.currentTier) {
                      // User needs onboarding - try to onboard as free tier
                      const onboardResponse = await fetch(
                        "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
                        {
                          method: "POST",
                          headers: {
                            "Content-Type": "application/json",
                            "Authorization": `Bearer ${auth.access}`,
                            "User-Agent": "google-api-nodejs-client/9.15.1",
                            "X-Goog-Api-Client": "gl-node/22.17.0",
                            "Client-Metadata": "ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI"
                          },
                          body: JSON.stringify({
                            tierId: "FREE",
                            metadata: {
                              ideType: "IDE_UNSPECIFIED",
                              platform: "PLATFORM_UNSPECIFIED",
                              pluginType: "GEMINI"
                            }
                          })
                        }
                      );
                      
                      if (onboardResponse.ok) {
                        const onboardData = await onboardResponse.json();
                        
                        // Poll until onboarding is complete
                        let attempts = 0;
                        while (!onboardData.done && attempts < 10) {
                          await new Promise(resolve => setTimeout(resolve, 2000));
                          const pollResponse = await fetch(
                            `https://cloudcode-pa.googleapis.com/v1internal/operations/${onboardData.name}`,
                            {
                              method: "GET",
                              headers: {
                                "Authorization": `Bearer ${auth.access}`,
                              }
                            }
                          );
                          if (pollResponse.ok) {
                            const pollData = await pollResponse.json();
                            if (pollData.done && pollData.response?.cloudaicompanionProject?.id) {
                              managedProjectId = pollData.response.cloudaicompanionProject.id;
                              break;
                            }
                          }
                          attempts++;
                        }
                        
                        if (managedProjectId) {
                          // Save the managed project
                          const [refreshToken] = (auth.refresh || "").split('|');
                          await client.auth.set({
                            path: { id: "gemini-cli" },
                            body: {
                              type: "oauth",
                              refresh: `${refreshToken}||${managedProjectId}`,
                              access: auth.access,
                              expires: auth.expires,
                            },
                          });
                        }
                      }
                    }
                  }
                } catch (e) {
                  console.error('Failed to setup Code Assist project:', e);
                }
              }
              
              // Use user project if provided, otherwise use managed project
              const effectiveProjectId = projectId || managedProjectId;
              
              // Transform the request for Cloud Code Assist API
              let modifiedInput = input;
              let modifiedInit = { ...init, headers };
              
              if (typeof input === 'string') {
                // Check if this is a generativelanguage API call that needs transformation
                if (input.includes('generativelanguage.googleapis.com')) {
                  // Map generativelanguage endpoints to cloudcode-pa endpoints
                  if (input.includes('/models/')) {
                    // Extract model and action from URL
                    const urlParts = input.match(/\/models\/([^:]+):(\w+)/);
                    if (urlParts) {
                      const [, model, action] = urlParts;
                      
                      // Build Cloud Code Assist URL with proper parameters
                      // For streaming, add alt=sse parameter
                      const isStreaming = action === 'streamGenerateContent';
                      modifiedInput = `https://cloudcode-pa.googleapis.com/v1internal:${action}${isStreaming ? '?alt=sse' : ''}`;
                      
                      // Transform the request body to Gemini CLI format
                      if (init.body) {
                        try {
                          let bodyData = JSON.parse(init.body);
                          
                          // Convert Gemini format to Gemini CLI format
                          // Based on ConvertGeminiRequestToGeminiCLI from the Go code
                          const transformedBody = {
                            project: effectiveProjectId || "",  // Use effective project ID (user or managed)
                            model: model,
                            request: {}
                          };
                          
                          // Move all fields into the request object
                          Object.keys(bodyData).forEach(key => {
                            transformedBody.request[key] = bodyData[key];
                          });
                          
                          // Convert system_instruction to systemInstruction if present
                          if (transformedBody.request.system_instruction) {
                            transformedBody.request.systemInstruction = transformedBody.request.system_instruction;
                            delete transformedBody.request.system_instruction;
                          }
                          
                          // Remove model from request if it exists (it's at the top level now)
                          if (transformedBody.request.model) {
                            delete transformedBody.request.model;
                          }
                          
                          modifiedInit.body = JSON.stringify(transformedBody);
                          
                          // Update headers for SSE if streaming  
                          if (isStreaming) {
                            modifiedInit.headers['Accept'] = 'text/event-stream';
                          }
                          
                          // Add Gemini CLI specific headers (match CLIProxyAPI exactly)
                          modifiedInit.headers['User-Agent'] = 'google-api-nodejs-client/9.15.1';
                          modifiedInit.headers['X-Goog-Api-Client'] = 'gl-node/22.17.0';
                          modifiedInit.headers['Client-Metadata'] = 'ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI';
                        } catch (e) {
                          console.error('Failed to parse/transform request body:', e);
                        }
                      }
                    }
                  }
                }
              }
              
              // Make the request and handle response transformation
              const response = await fetch(modifiedInput, modifiedInit);
              
              // Check if this was a Gemini CLI API call that needs response transformation
              if (modifiedInput.includes('cloudcode-pa.googleapis.com')) {
                try {
                  // Clone the response so we can read it
                  const clonedResponse = response.clone();
                  const responseText = await clonedResponse.text();
                  
                  // Handle streaming responses (SSE format)
                  if (modifiedInit.headers['Accept'] === 'text/event-stream') {
                    // For streaming, transform each data line
                    const transformedLines = responseText.split('\n').map(line => {
                      if (line.startsWith('data: ')) {
                        const data = line.substring(6);
                        if (!data.trim()) {
                          return '';
                        }
                        if (data && data !== '[DONE]') {
                          try {
                            const parsed = JSON.parse(data);
                            // Unwrap the response field if it exists
                            if (parsed.response) {
                              return 'data: ' + JSON.stringify(parsed.response);
                            }
                          } catch (e) {
                            // If parsing fails, return original line
                          }
                        }
                      }
                      return line;
                    }).join('\n');
                    
                    // Create a new response with transformed data
                    return new Response(transformedLines, {
                      status: response.status,
                      statusText: response.statusText,
                      headers: response.headers
                    });
                  } else {
                    // For non-streaming responses
                    try {
                      const responseData = JSON.parse(responseText);
                      // Unwrap the response field if it exists
                      if (responseData.response) {
                        return new Response(JSON.stringify(responseData.response), {
                          status: response.status,
                          statusText: response.statusText,
                          headers: response.headers
                        });
                      }
                    } catch (e) {
                      // If parsing fails, return original response
                    }
                  }
                } catch (e) {
                  console.error('Failed to transform response:', e);
                }
              }
              
              return response;
            },
          };
        }

        return {};
      },
      methods: [
        {
          label: "OAuth with Google (Gemini CLI)",
          type: "oauth", 
          authorize: async () => {
            // Prompt for project ID first
            console.log("\n=== Google Gemini OAuth Setup ===");
            console.log("Enter your Google Cloud Project ID (optional, press Enter to skip):");
            console.log("Note: If you skip, the API will attempt to use your default project.");
            
            const readline = require('readline');
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout
            });
            
            const projectId = await new Promise((resolve) => {
              rl.question('Project ID: ', (answer) => {
                rl.close();
                resolve(answer.trim() || "");
              });
            });
            
            // Generate OAuth URL with the project ID
            const { url, verifier } = await authorizeGemini(projectId);
            
            return {
              url: url,
              instructions: "Visit the URL above, complete OAuth, then paste the final localhost URL (e.g., http://localhost:8085/oauth2callback?code=...): ",
              method: "code",
              callback: async (callbackUrl) => {
                try {
                  // Parse the callback URL to extract code and state
                  const urlObj = new URL(callbackUrl);
                  const code = urlObj.searchParams.get('code');
                  const state = urlObj.searchParams.get('state');
                  
                  if (!code || !state) {
                    return { type: "failed", error: "Missing code or state in callback URL" };
                  }
                  
                  const credentials = await exchangeGemini(code, state);
                  return credentials;
                } catch (error) {
                  return { type: "failed", error: error.message };
                }
              },
            };
          },
        },

        {
          provider: "google",
          label: "Manually enter API Key",
          type: "api",
        },
      ],
    },
  };
}

// Export both names for compatibility
export const GoogleOAuthPlugin = GeminiCLIOAuthPlugin;

#!/bin/sh
# Renders join.txt for the website (remotessd.com/join.txt) with the production addresses.
#   sh render-join-txt.sh > join.txt
API_URL=${API_URL:-https://app.remotessd.com}
MCP_URL=${MCP_URL:-https://mcp.remotessd.com/mcp}
sed -e "s#{{API_URL}}#$API_URL#g" -e "s#{{MCP_URL}}#$MCP_URL#g" "$(dirname "$0")/src/join.txt"

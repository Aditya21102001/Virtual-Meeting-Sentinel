package com.agmsentinel.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

/**
 * Configuration for {@link com.agmsentinel.service.KeepAliveScheduler}.
 *
 * <p>Controls both the self-keep-alive ping (using {@code RENDER_EXTERNAL_URL} when deployed
 * on Render) and the periodic AI-service keep-alive ping.
 */
@Component
@ConfigurationProperties(prefix = "keep-alive")
public class KeepAliveProperties {

    /** Master switch for all scheduled keep-alive pings. */
    private boolean enabled = true;

    /** Delay in milliseconds between the end of one keep-alive cycle and the next. */
    private long intervalMs = 480_000L;

    /** Initial delay in milliseconds after startup before the first keep-alive cycle. */
    private long initialDelayMs = 30_000L;

    /**
     * Public base URL of this backend instance (injected automatically by Render as
     * {@code RENDER_EXTERNAL_URL}). Blank locally and in tests so self-ping is inert.
     */
    private String selfUrl = "";

    /** Path appended to {@link #selfUrl} when pinging through the platform's external edge. */
    private String selfHealthPath = "/health";

    /** Whether the scheduler should also ping the Python AI service's {@code /health}. */
    private boolean aiEnabled = true;

    /** Per-request HTTP timeout in milliseconds for each keep-alive ping. */
    private long pingTimeoutMs = 15_000L;

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    public long getIntervalMs() {
        return intervalMs;
    }

    public void setIntervalMs(long intervalMs) {
        this.intervalMs = intervalMs;
    }

    public long getInitialDelayMs() {
        return initialDelayMs;
    }

    public void setInitialDelayMs(long initialDelayMs) {
        this.initialDelayMs = initialDelayMs;
    }

    public String getSelfUrl() {
        return selfUrl;
    }

    public void setSelfUrl(String selfUrl) {
        this.selfUrl = selfUrl;
    }

    public String getSelfHealthPath() {
        return selfHealthPath;
    }

    public void setSelfHealthPath(String selfHealthPath) {
        this.selfHealthPath = selfHealthPath;
    }

    public boolean isAiEnabled() {
        return aiEnabled;
    }

    public void setAiEnabled(boolean aiEnabled) {
        this.aiEnabled = aiEnabled;
    }

    public long getPingTimeoutMs() {
        return pingTimeoutMs;
    }

    public void setPingTimeoutMs(long pingTimeoutMs) {
        this.pingTimeoutMs = pingTimeoutMs;
    }

    /**
     * Resolves the full external health URL for this backend, or {@code null} when
     * {@link #selfUrl} is blank (local development and tests).
     */
    public String resolvedSelfHealthUrl() {
        return joinUrl(selfUrl, selfHealthPath);
    }

    /** Joins a base URL and a path without duplicating or dropping slashes. */
    public static String joinUrl(String baseUrl, String path) {
        if (baseUrl == null) {
            return null;
        }
        String trimmedBase = baseUrl.trim();
        if (trimmedBase.isEmpty()) {
            return null;
        }
        while (trimmedBase.endsWith("/")) {
            trimmedBase = trimmedBase.substring(0, trimmedBase.length() - 1);
        }
        String cleanPath = (path == null || path.isBlank()) ? "/health" : path.trim();
        if (!cleanPath.startsWith("/")) {
            cleanPath = "/" + cleanPath;
        }
        return trimmedBase + cleanPath;
    }
}

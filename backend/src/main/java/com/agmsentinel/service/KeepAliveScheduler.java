package com.agmsentinel.service;

import com.agmsentinel.config.KeepAliveProperties;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.reactive.function.client.WebClient;

import java.time.Duration;

/**
 * Periodically keeps both this backend (through the host's external edge) and the AI service
 * warm so neither hits an idle sleep timeout while the application is running.
 *
 * <h2>Why self-ping matters on Render</h2>
 * Render automatically injects {@code RENDER_EXTERNAL_URL} into deployed web services and
 * resets the 15-minute idle timer only when requests arrive through that external edge. While
 * the JVM is awake, pinging {@code <RENDER_EXTERNAL_URL>/health} every 8 minutes resets the
 * timer continuously. Locally and in tests ({@code RENDER_EXTERNAL_URL} unset), the self-ping
 * is completely inert.
 *
 * <h2>Why it also pings the AI service</h2>
 * {@link AiWarmupService} wakes the AI service reactively on login, but during quiet periods
 * between logins the AI container would otherwise spin down on its own. Pinging its
 * {@code /health} endpoint on the same cadence keeps both services warm together.
 *
 * <h2>Cost</h2>
 * {@code /health} on both services returns static metadata without touching the database,
 * embedding model, or LLM providers.
 */
@Component
public class KeepAliveScheduler {

    private static final Logger log = LoggerFactory.getLogger(KeepAliveScheduler.class);

    private final WebClient web;
    private final KeepAliveProperties props;
    private final String aiHealthUrl;

    public KeepAliveScheduler(
            WebClient.Builder builder,
            @Value("${ai.service.url:http://localhost:8000}") String aiBaseUrl,
            KeepAliveProperties props) {
        this.web = builder.build();
        this.props = props;
        this.aiHealthUrl = KeepAliveProperties.joinUrl(aiBaseUrl, "/health");
    }

    /**
     * Periodic keep-alive cycle. Runs on a fixed delay so the interval is measured from the
     * <em>end</em> of each cycle, not the start — a slow response shifts the next attempt
     * forward rather than stacking up.
     */
    @Scheduled(
        fixedDelayString = "${keep-alive.interval-ms:480000}",
        initialDelayString = "${keep-alive.initial-delay-ms:30000}"
    )
    public void keepWarm() {
        if (!props.isEnabled()) {
            return;
        }
        pingSelf();
        pingAiService();
    }

    /**
     * Pings this backend via {@code RENDER_EXTERNAL_URL} when configured.
     * No-op when {@code keep-alive.self-url} is blank.
     */
    public boolean pingSelf() {
        if (!props.isEnabled()) {
            return false;
        }
        String selfHealthUrl = props.resolvedSelfHealthUrl();
        if (selfHealthUrl == null) {
            return false;
        }
        return pingEndpoint("self", selfHealthUrl);
    }

    /**
     * Pings the Python AI service's {@code /health} endpoint when enabled and configured.
     */
    public boolean pingAiService() {
        if (!props.isEnabled() || !props.isAiEnabled() || aiHealthUrl == null) {
            return false;
        }
        return pingEndpoint("AI service", aiHealthUrl);
    }

    private boolean pingEndpoint(String label, String url) {
        Duration timeout = Duration.ofMillis(Math.max(1000L, props.getPingTimeoutMs()));
        try {
            web.get().uri(url)
               .retrieve()
               .toBodilessEntity()
               .timeout(timeout)
               .block();
            log.debug("{} keep-alive ping OK ({})", label, url);
            return true;
        } catch (RuntimeException e) {
            // WARN, not ERROR — a dependency or edge proxy may be rebooting; next tick will retry.
            log.warn("{} keep-alive ping failed ({}): {}", label, url, e.getMessage());
            return false;
        }
    }
}

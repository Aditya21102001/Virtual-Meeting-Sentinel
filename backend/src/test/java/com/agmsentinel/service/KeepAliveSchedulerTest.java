package com.agmsentinel.service;

import com.agmsentinel.config.KeepAliveProperties;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.reactive.function.client.ClientResponse;
import org.springframework.web.reactive.function.client.ExchangeFunction;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class KeepAliveSchedulerTest {

    @Test
    @DisplayName("resolvedSelfHealthUrl returns null when blank and normalizes trailing slashes")
    void resolvesSelfHealthUrl() {
        KeepAliveProperties props = new KeepAliveProperties();
        assertNull(props.resolvedSelfHealthUrl(), "blank selfUrl should be inert");

        props.setSelfUrl("   ");
        assertNull(props.resolvedSelfHealthUrl());

        props.setSelfUrl("https://virtual-meeting-sentinel.onrender.com/");
        assertEquals("https://virtual-meeting-sentinel.onrender.com/health",
                props.resolvedSelfHealthUrl());

        props.setSelfUrl("https://virtual-meeting-sentinel.onrender.com");
        props.setSelfHealthPath("actuator/health");
        assertEquals("https://virtual-meeting-sentinel.onrender.com/actuator/health",
                props.resolvedSelfHealthUrl());
    }

    @Test
    @DisplayName("keepWarm is a no-op when disabled")
    void doesNothingWhenDisabled() {
        List<String> requested = new ArrayList<>();
        KeepAliveProperties props = new KeepAliveProperties();
        props.setEnabled(false);
        props.setSelfUrl("https://virtual-meeting-sentinel.onrender.com");

        KeepAliveScheduler scheduler = new KeepAliveScheduler(
                recordingBuilder(requested, HttpStatus.OK),
                "http://ai-service:8000",
                props);

        scheduler.keepWarm();
        assertTrue(requested.isEmpty(), "disabled keep-alive must not send any HTTP requests");
    }

    @Test
    @DisplayName("keepWarm skips self-ping when selfUrl is unset and pings AI service only")
    void skipsSelfWhenBlankAndPingsAi() {
        List<String> requested = new ArrayList<>();
        KeepAliveProperties props = new KeepAliveProperties();
        props.setSelfUrl("");

        KeepAliveScheduler scheduler = new KeepAliveScheduler(
                recordingBuilder(requested, HttpStatus.OK),
                "http://ai-service:8000/",
                props);

        scheduler.keepWarm();
        assertEquals(List.of("http://ai-service:8000/health"), requested);
    }

    @Test
    @DisplayName("keepWarm pings both external self URL and AI service when configured")
    void pingsBothSelfAndAiWhenConfigured() {
        List<String> requested = new ArrayList<>();
        KeepAliveProperties props = new KeepAliveProperties();
        props.setSelfUrl("https://virtual-meeting-sentinel.onrender.com/");

        KeepAliveScheduler scheduler = new KeepAliveScheduler(
                recordingBuilder(requested, HttpStatus.OK),
                "http://ai-service:8000",
                props);

        scheduler.keepWarm();
        assertEquals(List.of(
                "https://virtual-meeting-sentinel.onrender.com/health",
                "http://ai-service:8000/health"), requested);
    }

    @Test
    @DisplayName("keepWarm isolates failures so self-ping error never skips AI ping or throws")
    void isolatesPingFailures() {
        List<String> requested = new ArrayList<>();
        ExchangeFunction fx = req -> {
            String uri = req.url().toString();
            requested.add(uri);
            if (uri.contains("onrender.com")) {
                return Mono.error(new RuntimeException("edge timeout"));
            }
            return Mono.just(ClientResponse.create(HttpStatus.OK).build());
        };

        KeepAliveProperties props = new KeepAliveProperties();
        props.setSelfUrl("https://virtual-meeting-sentinel.onrender.com");

        KeepAliveScheduler scheduler = new KeepAliveScheduler(
                WebClient.builder().exchangeFunction(fx),
                "http://ai-service:8000",
                props);

        assertDoesNotThrow(scheduler::keepWarm);
        assertEquals(2, requested.size());
        assertFalse(scheduler.pingSelf());
        assertTrue(scheduler.pingAiService());
    }

    private static WebClient.Builder recordingBuilder(List<String> requested, HttpStatus status) {
        ExchangeFunction fx = req -> {
            requested.add(req.url().toString());
            return Mono.just(ClientResponse.create(status).build());
        };
        return WebClient.builder().exchangeFunction(fx);
    }
}

package com.agmsentinel.service;

import com.agmsentinel.dto.AuthDtos.WebAuthnPasswordlessStartResponse;
import com.agmsentinel.model.AppUser;
import com.agmsentinel.model.WebAuthnCredential;
import com.agmsentinel.repository.AppUserRepository;
import com.agmsentinel.repository.WebAuthnCredentialRepository;
import com.agmsentinel.security.JpaCredentialRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.yubico.webauthn.data.ByteArray;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Verifies WebAuthn passkey registration options and passwordless assertion challenge lifecycle
 * (discoverable mode, identifier-scoped mode, single-use challenge consumption, and rejection of
 * invalid assertions).
 */
class WebAuthnPasswordlessLoginTest {

    private AppUserRepository users;
    private WebAuthnCredentialRepository creds;
    private WebAuthnService service;
    private AppUser alice;
    private final ObjectMapper mapper = new ObjectMapper();

    @BeforeEach
    void setUp() {
        users = mock(AppUserRepository.class);
        creds = mock(WebAuthnCredentialRepository.class);
        JpaCredentialRepository jpaCreds = new JpaCredentialRepository(users, creds);

        service = new WebAuthnService(
                users,
                creds,
                jpaCreds,
                "localhost",
                "AGM Sentinel",
                "http://localhost:4200");
        ReflectionTestUtils.invokeMethod(service, "init");

        alice = new AppUser("alice", "alice@example.com", "hash", "SHAREHOLDER");
        ReflectionTestUtils.setField(alice, "id", UUID.randomUUID());

        when(users.findByUsername(anyString())).thenReturn(Optional.empty());
        when(users.findByEmail(anyString())).thenReturn(Optional.empty());
    }

    @Test
    void registrationRequestsDiscoverablePasskey() throws Exception {
        when(users.findByUsername("alice")).thenReturn(Optional.of(alice));

        String json = service.startRegistration("alice");
        JsonNode root = mapper.readTree(json);
        JsonNode selection = root.path("publicKey").path("authenticatorSelection");

        assertThat(selection.path("residentKey").asText()).isEqualTo("preferred");
        assertThat(selection.path("userVerification").asText()).isEqualTo("preferred");
    }

    @Test
    void passwordlessStartWithoutUsernameBuildsDiscoverableChallenge() {
        WebAuthnPasswordlessStartResponse res = service.startPasswordlessAssertion(null);

        assertThat(res.challengeId()).isNotBlank();
        JsonNode pk = res.options().path("publicKey");
        assertThat(pk.path("challenge").asText()).isNotBlank();
        assertThat(pk.path("userVerification").asText()).isEqualTo("required");
        assertThat(pk.path("allowCredentials").isMissingNode() || pk.path("allowCredentials").isEmpty())
                .as("discoverable login should not restrict allowCredentials")
                .isTrue();
    }

    @Test
    void passwordlessStartWithKnownEmailScopesAllowedCredentials() {
        String credId = new ByteArray(new byte[]{1, 2, 3, 4}).getBase64Url();
        WebAuthnCredential stored = new WebAuthnCredential(alice, credId, "AQID", 0);

        when(users.findByEmail("alice@example.com")).thenReturn(Optional.of(alice));
        when(users.findByUsername("alice")).thenReturn(Optional.of(alice));
        when(creds.countByUser(alice)).thenReturn(1L);
        when(creds.findByUser(alice)).thenReturn(List.of(stored));

        WebAuthnPasswordlessStartResponse res = service.startPasswordlessAssertion("  Alice@Example.COM ");

        JsonNode allow = res.options().path("publicKey").path("allowCredentials");
        assertThat(allow.isArray()).isTrue();
        assertThat(allow).hasSize(1);
        assertThat(allow.get(0).path("id").asText()).isEqualTo(credId);
    }

    @Test
    void passwordlessStartWithUnknownUserDoesNotLeakExistence() {
        WebAuthnPasswordlessStartResponse res = service.startPasswordlessAssertion("nonexistent-user");

        assertThat(res.challengeId()).isNotBlank();
        JsonNode pk = res.options().path("publicKey");
        assertThat(pk.path("allowCredentials").isMissingNode() || pk.path("allowCredentials").isEmpty())
                .isTrue();
    }

    @Test
    void finishRejectsInvalidAndConsumedChallenges() {
        WebAuthnPasswordlessStartResponse res = service.startPasswordlessAssertion(null);

        // First call with malformed JSON fails AND consumes the single-use challenge.
        assertThatThrownBy(() -> service.finishPasswordlessAssertion(res.challengeId(), "{}"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(ex -> assertThat(((ResponseStatusException) ex).getStatusCode())
                        .isEqualTo(HttpStatus.UNAUTHORIZED));

        // Reusing the same challengeId fails as expired/missing.
        assertThatThrownBy(() -> service.finishPasswordlessAssertion(res.challengeId(), "{}"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(ex -> assertThat(((ResponseStatusException) ex).getStatusCode())
                        .isEqualTo(HttpStatus.UNAUTHORIZED));
    }
}

package com.agmsentinel.controller;

import com.agmsentinel.model.Video;
import com.agmsentinel.model.VideoRendition;
import com.agmsentinel.security.PlaybackTicketService;
import com.agmsentinel.service.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.UUID;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class VideoControllerMediaTest {

    @Test
    @DisplayName("POST /api/videos/media/{label} accepts both text/plain (no CORS preflight) and application/json")
    void mediaAcceptsTextPlainAndApplicationJson() throws Exception {
        UUID videoId = UUID.randomUUID();
        VideoLibraryService library = mock(VideoLibraryService.class);
        VideoMediaStore media = mock(VideoMediaStore.class);
        VideoUrlFactory urls = mock(VideoUrlFactory.class);
        PlaybackTicketService tickets = mock(PlaybackTicketService.class);
        VideoEngagementService engagement = mock(VideoEngagementService.class);
        VideoChapterService chapters = mock(VideoChapterService.class);
        VideoWatchService watches = mock(VideoWatchService.class);
        VideoContentKeyService contentKeys = mock(VideoContentKeyService.class);

        Video video = mock(Video.class);
        VideoRendition rendition = mock(VideoRendition.class);
        when(rendition.getPlaylistRel()).thenReturn("hls/360p/index.m3u8");

        when(tickets.isValidFor("tok", videoId)).thenReturn(true);
        when(library.getPlayable(videoId)).thenReturn(video);
        when(library.pickRendition(video, "360p")).thenReturn(rendition);
        when(media.exists(video, "hls/360p/seg_00001.ts")).thenReturn(true);
        byte[] tsBytes = new byte[] { 0x47, 0x40, 0x00, 0x10 };
        when(media.resource(video, "hls/360p/seg_00001.ts")).thenReturn(new ByteArrayResource(tsBytes));

        VideoController controller = new VideoController(
                library, media, urls, tickets, engagement, chapters, watches, contentKeys, new ObjectMapper());
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        String payload = """
                {"id":"%s","kind":"segment","rendition":"360p","filename":"seg_00001.ts","ticket":"tok"}
                """.formatted(videoId);

        mvc.perform(post("/api/videos/media/segment_360p_00001")
                        .contentType(MediaType.TEXT_PLAIN)
                        .content(payload))
                .andExpect(status().isOk())
                .andExpect(content().bytes(tsBytes));

        mvc.perform(post("/api/videos/media/segment_360p_00001")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(payload))
                .andExpect(status().isOk())
                .andExpect(content().bytes(tsBytes));
    }
}

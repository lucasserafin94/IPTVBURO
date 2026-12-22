package com.lucasserafin94.iptvburo.di

import com.lucasserafin94.iptvburo.core.logging.AndroidAppLogger
import com.lucasserafin94.iptvburo.core.logging.AppLogger
import com.lucasserafin94.iptvburo.data.diagnostics.ProviderProbe
import com.lucasserafin94.iptvburo.data.diagnostics.XtreamProviderProbe
import com.lucasserafin94.iptvburo.data.discovery.DataStoreShelfCache
import com.lucasserafin94.iptvburo.data.discovery.ShelfCache
import com.lucasserafin94.iptvburo.data.preferences.AndroidWebSessionCleaner
import com.lucasserafin94.iptvburo.data.preferences.CatalogueGuard
import com.lucasserafin94.iptvburo.data.preferences.CatalogueGuardPreferences
import com.lucasserafin94.iptvburo.data.preferences.DataStoreOnboardingPreferences
import com.lucasserafin94.iptvburo.data.preferences.SourceMergePreferences
import com.lucasserafin94.iptvburo.data.preferences.SourceMergeSettings
import com.lucasserafin94.iptvburo.data.preferences.SubtitlePreferences
import com.lucasserafin94.iptvburo.data.preferences.BannerSoundPreferences
import com.lucasserafin94.iptvburo.data.preferences.BannerSoundSettings
import com.lucasserafin94.iptvburo.data.preferences.SubtitleSettings
import com.lucasserafin94.iptvburo.data.preferences.WebServicePreferences
import com.lucasserafin94.iptvburo.data.preferences.WebServiceSettings
import com.lucasserafin94.iptvburo.data.preferences.WebSessionCleaner
import com.lucasserafin94.iptvburo.data.preferences.OnboardingPreferences
import com.lucasserafin94.iptvburo.data.licensing.AndroidLicenseClient
import com.lucasserafin94.iptvburo.data.licensing.AndroidLicenseService
import com.lucasserafin94.iptvburo.data.reminders.ReminderScheduler
import com.lucasserafin94.iptvburo.data.cache.ArtworkCache
import com.lucasserafin94.iptvburo.data.cache.ArtworkCacheAccess
import com.lucasserafin94.iptvburo.data.preferences.CachePreferences
import com.lucasserafin94.iptvburo.data.preferences.CacheSettingsStore
import com.lucasserafin94.iptvburo.data.preferences.NotificationCentrePreferences
import com.lucasserafin94.iptvburo.data.preferences.NotificationCentreStore
import com.lucasserafin94.iptvburo.data.preferences.PlaybackSessionPreferences
import com.lucasserafin94.iptvburo.data.preferences.PlaybackSessionStore
import com.lucasserafin94.iptvburo.data.reminders.ReminderScheduling
import com.lucasserafin94.iptvburo.data.repository.CatalogRepository
import com.lucasserafin94.iptvburo.data.repository.RoomCatalogRepository
import com.lucasserafin94.iptvburo.data.security.AndroidKeystoreChannelFieldCipher
import com.lucasserafin94.iptvburo.data.security.AndroidKeystoreSourceConnectionStore
import com.lucasserafin94.iptvburo.data.security.ChannelFieldCipher
import com.lucasserafin94.iptvburo.data.security.SourceConnectionStore
import com.lucasserafin94.iptvburo.data.security.AndroidMetadataKeyStore
import com.lucasserafin94.iptvburo.data.security.MetadataKeyStore
import com.lucasserafin94.iptvburo.domain.model.PlaybackProgressRepository
import com.lucasserafin94.iptvburo.playback.RoomPlaybackProgressRepository
import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class DataBindingsModule {
    @Binds
    abstract fun bindAppLogger(implementation: AndroidAppLogger): AppLogger

    @Binds
    @Singleton
    abstract fun bindReminderScheduling(implementation: ReminderScheduler): ReminderScheduling

    @Binds
    @Singleton
    abstract fun bindArtworkCacheAccess(
        implementation: ArtworkCache,
    ): ArtworkCacheAccess

    @Binds
    @Singleton
    abstract fun bindCacheSettingsStore(
        implementation: CachePreferences,
    ): CacheSettingsStore

    @Binds
    @Singleton
    abstract fun bindNotificationCentreStore(
        implementation: NotificationCentrePreferences,
    ): NotificationCentreStore

    @Binds
    @Singleton
    abstract fun bindPlaybackSessionStore(
        implementation: PlaybackSessionPreferences,
    ): PlaybackSessionStore

    @Binds
    abstract fun bindOnboardingPreferences(
        implementation: DataStoreOnboardingPreferences,
    ): OnboardingPreferences

    @Binds
    abstract fun bindShelfCache(
        implementation: DataStoreShelfCache,
    ): ShelfCache

    @Binds
    abstract fun bindCatalogueGuard(
        implementation: CatalogueGuardPreferences,
    ): CatalogueGuard

    @Binds
    abstract fun bindSubtitleSettings(
        implementation: SubtitlePreferences,
    ): SubtitleSettings

    @Binds
    abstract fun bindWebServiceSettings(
        implementation: WebServicePreferences,
    ): WebServiceSettings

    @Binds
    abstract fun bindWebSessionCleaner(
        implementation: AndroidWebSessionCleaner,
    ): WebSessionCleaner

    @Binds
    abstract fun bindBannerSoundSettings(
        implementation: BannerSoundPreferences,
    ): BannerSoundSettings

    @Binds
    abstract fun bindCatalogRepository(
        implementation: RoomCatalogRepository,
    ): CatalogRepository

    @Binds
    @Singleton
    abstract fun bindSourceConnectionStore(
        implementation: AndroidKeystoreSourceConnectionStore,
    ): SourceConnectionStore

    /**
     * The measurements behind the diagnostics screen.
     *
     * Behind an interface so the tester can be exercised without a socket: those readings decide
     * what somebody is told about their own connection, and that is worth testing directly.
     */
    @Binds
    @Singleton
    abstract fun bindProviderProbe(implementation: XtreamProviderProbe): ProviderProbe

    /** Whether every configured subscription is browsed as one catalogue. */
    @Binds
    @Singleton
    abstract fun bindSourceMergeSettings(
        implementation: SourceMergePreferences,
    ): SourceMergeSettings

    @Binds
    @Singleton
    abstract fun bindChannelFieldCipher(
        implementation: AndroidKeystoreChannelFieldCipher,
    ): ChannelFieldCipher

    @Binds
    @Singleton
    abstract fun bindLicenseService(implementation: AndroidLicenseClient): AndroidLicenseService

    @Binds
    @Singleton
    abstract fun bindMetadataKeyStore(implementation: AndroidMetadataKeyStore): MetadataKeyStore

    @Binds
    @Singleton
    abstract fun bindPlaybackProgressRepository(
        implementation: RoomPlaybackProgressRepository,
    ): PlaybackProgressRepository
}

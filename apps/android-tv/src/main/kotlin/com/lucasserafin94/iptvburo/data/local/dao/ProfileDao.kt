package com.lucasserafin94.iptvburo.data.local.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import com.lucasserafin94.iptvburo.data.local.entity.ProfileEntity
import kotlinx.coroutines.flow.Flow

@Dao
interface ProfileDao {
    @Query("SELECT * FROM profiles ORDER BY sort_order, created_at_epoch_millis")
    fun observeAll(): Flow<List<ProfileEntity>>

    @Query("SELECT * FROM profiles WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): ProfileEntity?

    @Query("SELECT COUNT(*) FROM profiles")
    suspend fun count(): Int

    @Query("SELECT COALESCE(MAX(sort_order), -1) FROM profiles")
    suspend fun maxSortOrder(): Int

    /**
     * Updated in place, never replaced.
     *
     * `INSERT OR REPLACE` deletes the old row first, and that delete cascades: renaming a profile
     * emptied its favourites, progress, reminders and followed series.
     */
    @Upsert
    suspend fun upsert(profile: ProfileEntity)

    @Query("DELETE FROM profiles WHERE id = :id")
    suspend fun delete(id: String)
}

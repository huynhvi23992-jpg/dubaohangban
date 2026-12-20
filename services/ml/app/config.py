from functools import lru_cache
from typing import Optional

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    env: str = Field("development", alias="NODE_ENV")
    ml_service_token: str = Field("", alias="ML_SERVICE_TOKEN")
    redis_url: str = Field("redis://localhost:6379", alias="REDIS_URL")
    s3_endpoint: Optional[str] = Field(None, alias="S3_ENDPOINT")
    s3_region: str = Field("us-east-1", alias="S3_REGION")
    s3_access_key_id: Optional[str] = Field(None, alias="S3_ACCESS_KEY_ID")
    s3_secret_access_key: Optional[str] = Field(None, alias="S3_SECRET_ACCESS_KEY")
    max_concurrent_jobs: int = Field(2, alias="ML_MAX_CONCURRENT_JOBS")
    sandbox_timeout_sec: int = Field(120, alias="ML_SANDBOX_TIMEOUT_SEC")
    sandbox_memory_mb: int = Field(2048, alias="ML_SANDBOX_MEMORY_MB")
    model_cache_size: int = Field(16, alias="ML_MODEL_CACHE_SIZE")
    # Directories that file:// URIs may point into (dev / tests only).
    local_storage_root: str = Field("/tmp/modelforge", alias="ML_LOCAL_STORAGE_ROOT")
    log_level: str = Field("INFO", alias="LOG_LEVEL")


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]

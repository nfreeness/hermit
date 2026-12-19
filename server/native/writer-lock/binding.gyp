{
  "targets": [
    {
      "target_name": "writer_lock",
      "sources": ["src/writer_lock.c"],
      "defines": ["NAPI_VERSION=8"],
      "cflags": ["-Wall", "-Wextra"],
      "conditions": [
        ["OS=='mac'", {
          "xcode_settings": {
            "OTHER_CFLAGS": ["-Wall", "-Wextra", "-std=c99"]
          }
        }],
        ["OS!='win'", {
          "cflags": ["-std=c99"]
        }]
      ]
    }
  ]
}

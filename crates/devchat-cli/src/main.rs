use devchat_cli::{default_cli_bridge_path, parse_send_args, send_file_to_desktop};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let parsed = match parse_send_args(&args) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };

    let bridge_path = default_cli_bridge_path();
    match send_file_to_desktop(&bridge_path, &parsed.room, &parsed.file).await {
        Ok(resp) => {
            println!(
                "DevChat CLI: {} (file: {}, request: {})",
                resp.message,
                resp.sanitized_name.unwrap_or_else(|| "file".to_string()),
                resp.request_id.unwrap_or_else(|| "pending".to_string())
            );
        }
        Err(e) => {
            eprintln!("DevChat CLI error: {e}");
            std::process::exit(1);
        }
    }
}
